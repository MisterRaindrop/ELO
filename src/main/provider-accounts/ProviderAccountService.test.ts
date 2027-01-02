import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { readFile as readCodexFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  accountProviderIds,
  SYSTEM_ACCOUNT_ID,
} from "../../shared/provider-accounts";
import { loginEnvironment, openCodeQuotaEnvironment } from "../login-environment";
import { createOpenCodeRateLimitProvider } from "../rate-limits/opencode-provider";
import { deriveClaudeKeychainService } from "../rate-limits/claude-provider";
import { buildDesktopManagedLoginCommand, providerAuthFileCandidates, ProviderAccountService } from "./ProviderAccountService";
import { ProviderAccountStore } from "./ProviderAccountStore";

const tempDirs: string[] = [];
vi.mock("node:child_process", { spy: true });
vi.mock("node:fs/promises", { spy: true });
vi.mock("../login-environment");

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("provider paths and manual login", () => {
  it("looks up auth files in platform config and data roots", () => {
    expect(providerAuthFileCandidates("devin", { HOME: "/Users/me" }, "darwin")).toEqual([
      "/Users/me/.devin/auth.json", "/Users/me/Library/Application Support/devin/auth.json", "/Users/me/.config/devin/auth.json",
    ]);
    expect(providerAuthFileCandidates("devin", { HOME: "/home/me", XDG_CONFIG_HOME: "/data/config" }, "linux")).toEqual([
      "/home/me/.devin/auth.json", "/data/config/devin/auth.json",
    ]);
    expect(providerAuthFileCandidates("opencode", { HOME: "/home/me", XDG_DATA_HOME: "/data/shared" }, "linux")).toEqual(["/data/shared/opencode/auth.json"]);
    const env = { USERPROFILE: String.raw`C:\Users\Me`, APPDATA: String.raw`D:\Roaming`, LOCALAPPDATA: String.raw`D:\Local` };
    expect(providerAuthFileCandidates("devin", env, "win32")).toEqual([
      String.raw`C:\Users\Me\.devin\auth.json`, String.raw`D:\Roaming\devin\auth.json`, String.raw`D:\Local\devin\auth.json`,
    ]);
    expect(providerAuthFileCandidates("opencode", env, "win32")).toEqual([
      String.raw`C:\Users\Me\.local\share\opencode\auth.json`, String.raw`D:\Local\opencode\auth.json`, String.raw`D:\Roaming\opencode\auth.json`,
    ]);
    expect(providerAuthFileCandidates("antigravity", { HOME: "/Users/me" }, "darwin")).toEqual([
      "/Users/me/.gemini/antigravity-cli/antigravity-oauth-token",
    ]);
    expect(providerAuthFileCandidates("antigravity", env, "win32")).toEqual([
      String.raw`C:\Users\Me\.gemini\antigravity-cli\antigravity-oauth-token`,
    ]);
  });

  it("builds a Windows login command scoped to a child process and keeps a literal profile path", async () => {
    const directory = await makeTempDir("moshi-windows-login-");
    const service = new ProviderAccountService({
      store: new ProviderAccountStore({ dataDirectory: directory }), dataDirectory: directory, platform: "win32",
      probeAuth: async () => ({ authenticated: false }),
    });
    const added = await service.addAccount("codex", "Work");
    expect(added.loginCommand).toBe(buildDesktopManagedLoginCommand("codex", path.join(directory, "provider-accounts", "codex", added.account.profileDirName), "win32"));
    const profile = String.raw`D:\Profiles\O'Brien %Team%`;
    const command = buildDesktopManagedLoginCommand("claude", profile, "win32");
    expect(command).toMatch(/^powershell\.exe -NoProfile -EncodedCommand /u);
    expect(Buffer.from(command.split(" ").at(-1)!, "base64").toString("utf16le"))
      .toBe(`$env:CLAUDE_CONFIG_DIR = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(profile).toString("base64")}')); claude`);

    const openCodeCommand = buildDesktopManagedLoginCommand("opencode", profile, "win32");
    const script = Buffer.from(openCodeCommand.split(" ").at(-1)!, "base64").toString("utf16le");
    expect(script).toBe(
      "$env:OPENCODE_AUTH_CONTENT = $null; $env:OPENCODE_API_KEY = $null; $env:OPENCODE_DB = $null; " +
      `$env:XDG_DATA_HOME = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(profile).toString("base64")}')); opencode auth login`,
    );
  });
});

describe("ProviderAccountStore", () => {
  it("persists v1 atomically with 0600 permissions and no leftover temp files", async () => {
    const dir = await makeTempDir("moshi-pa-store-");
    const store = new ProviderAccountStore({ dataDirectory: dir });
    expect(await store.get()).toEqual({
      activeAccounts: {},
      accounts: [],
      preferences: {
        claudeUsagePolling: false,
        cursorUsagePolling: false,
        opencodeUsagePolling: false,
        antigravityUsagePolling: false,
        claudeTerminalSwitchBehavior: "ask",
        autoFailoverOnUsageLimit: false,
      },
    });

    const saved = await store.set({
      activeAccounts: { claude: "work-1234" },
      accounts: [
        {
          id: "work-1234",
          provider: "claude",
          label: "Work",
          createdAt: "2026-11-26T00:00:00.000Z",
          profileDirName: "work-1234",
        },
      ],
      preferences: {
        claudeUsagePolling: false,
        claudeTerminalSwitchBehavior: "new-sessions-only",
      },
    });
    expect(saved.activeAccounts.claude).toBe("work-1234");
    if (process.platform !== "win32") expect((await fs.stat(store.filePath)).mode & 0o777).toBe(0o600);
    expect(await fs.readdir(dir)).toEqual(["provider-accounts.json"]);
    expect(JSON.parse(await fs.readFile(store.filePath, "utf8"))).toMatchObject({
      version: 1,
      activeAccounts: { claude: "work-1234" },
    });
  });

  it("moves damaged files aside to .damaged and disables background polling", async () => {
    const dir = await makeTempDir("moshi-pa-damaged-");
    const store = new ProviderAccountStore({ dataDirectory: dir });
    await fs.writeFile(store.filePath, "{broken json", "utf8");

    expect(await store.get()).toEqual({
      activeAccounts: {},
      accounts: [],
      preferences: {
        claudeUsagePolling: false,
        cursorUsagePolling: false,
        opencodeUsagePolling: false,
        antigravityUsagePolling: false,
        claudeTerminalSwitchBehavior: "ask",
        autoFailoverOnUsageLimit: false,
      },
    });
    expect(await fs.readFile(`${store.filePath}.damaged`, "utf8")).toBe("{broken json");

    const dir2 = await makeTempDir("moshi-pa-noversion-");
    const store2 = new ProviderAccountStore({ dataDirectory: dir2 });
    await fs.writeFile(store2.filePath, JSON.stringify({ accounts: [] }), "utf8");
    expect(await store2.get()).toEqual(await store.get());
    expect(await fs.stat(`${store2.filePath}.damaged`)).toBeTruthy();
  });

  it("throws on unsupported future versions without overwriting or renaming, and clears failed load cache", async () => {
    const dir = await makeTempDir("moshi-pa-future-");
    const store = new ProviderAccountStore({ dataDirectory: dir });
    await fs.writeFile(store.filePath, JSON.stringify({ version: 99, accounts: [] }), "utf8");

    await expect(store.get()).rejects.toThrow(/version/i);
    expect(JSON.parse(await fs.readFile(store.filePath, "utf8"))).toHaveProperty("version", 99);
    await expect(fs.stat(`${store.filePath}.damaged`)).rejects.toThrow();

    // After the file is replaced with v1, subsequent get() retries cleanly rather than reusing a rejected promise.
    await fs.writeFile(store.filePath, JSON.stringify({ version: 1, activeAccounts: {}, accounts: [], preferences: {} }), "utf8");
    expect((await store.get()).accounts).toEqual([]);
  });

  it("does not rename to .damaged on transient OS read errors and retries cleanly afterward", async () => {
    const dir = await makeTempDir("moshi-pa-transient-");
    const store = new ProviderAccountStore({ dataDirectory: dir });
    const payload = JSON.stringify({
      version: 1,
      activeAccounts: { claude: "work-1" },
      accounts: [{ id: "work-1", provider: "claude", label: "Work", createdAt: "2026-11-26T00:00:00.000Z", profileDirName: "work-1" }],
      preferences: { claudeUsagePolling: true, claudeTerminalSwitchBehavior: "ask" },
    });
    await fs.writeFile(store.filePath, payload, "utf8");

    const readSpy = vi.spyOn(fs, "readFile").mockRejectedValueOnce(
      Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
    );
    await expect(store.get()).rejects.toThrow(/EACCES/);
    readSpy.mockRestore();

    // Original file must remain intact and NOT be moved to .damaged.
    await expect(fs.stat(`${store.filePath}.damaged`)).rejects.toThrow();
    expect(await fs.readFile(store.filePath, "utf8")).toBe(payload);

    // Subsequent get() succeeds because the rejected load promise was cleared.
    expect((await store.get()).activeAccounts.claude).toBe("work-1");
  });

  it("serializes concurrent writes safely", async () => {
    const dir = await makeTempDir("moshi-pa-concurrent-");
    const store = new ProviderAccountStore({ dataDirectory: dir });

    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        store.update((current) => ({
          ...current,
          accounts: [
            ...current.accounts,
            {
              id: `acct-${index}`,
              provider: "claude",
              label: `Account ${index}`,
              createdAt: "2026-11-26T00:00:00.000Z",
              profileDirName: `acct-${index}`,
            },
          ],
        })),
      ),
    );

    const fresh = new ProviderAccountStore({ dataDirectory: dir });
    const data = await fresh.get();
    expect(data.accounts).toHaveLength(8);
    expect(new Set(data.accounts.map((a) => a.id)).size).toBe(8);
  });
});

describe("ProviderAccountService.resolveLaunchAccount", () => {
  async function setup(platform?: NodeJS.Platform) {
    const dataDirectory = await makeTempDir("elo-launch-account-");
    const store = new ProviderAccountStore({ dataDirectory });
    const service = new ProviderAccountService({ dataDirectory, store, platform });
    return { dataDirectory, store, service };
  }

  it("resolves the system login, an explicit inactive profile and the active profile with their labels", async () => {
    const { service, dataDirectory } = await setup();
    const system = { status: "system", accountId: "system", label: expect.any(String), env: {}, unset: [] };
    await expect(service.resolveLaunchAccount("codex")).resolves.toEqual(system);
    const { account } = await service.addAccount("codex", "Work");
    const managed = {
      status: "managed", accountId: account.id, label: "Work",
      env: { CODEX_HOME: path.join(dataDirectory, "provider-accounts", "codex", account.profileDirName) },
      unset: [],
    };
    await expect(service.resolveLaunchAccount("codex", { accountId: account.id })).resolves.toEqual(managed);
    await expect(service.resolveLaunchAccount("codex")).resolves.toEqual(system);
    await service.activateAccount("codex", account.id);
    await expect(service.resolveLaunchAccount("codex", { savedEnv: { OTHER: "value" } })).resolves.toEqual(managed);
    await expect(service.resolveLaunchAccount("codex", { accountId: SYSTEM_ACCOUNT_ID })).resolves.toEqual(system);
    await service.renameAccount("codex", account.id, "Team");
    await expect(service.resolveLaunchAccount("codex")).resolves.toEqual({ ...managed, label: "Team" });
  });

  it("keeps Antigravity independent of Gemini and never claims ownership of unmanaged providers", async () => {
    const { service, dataDirectory, store } = await setup();
    const { account } = await service.addAccount("gemini", "Google");
    await service.activateAccount("gemini", account.id);
    await expect(service.resolveLaunchAccount("gemini")).resolves.toEqual({
      status: "managed", accountId: account.id, label: "Google",
      env: { GEMINI_CLI_HOME: path.join(dataDirectory, "provider-accounts", "gemini", account.profileDirName) },
      unset: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    });
    const reads = vi.spyOn(store, "get");
    for (const agent of ["antigravity", "devin", "kimi"] as const) {
      await expect(service.resolveLaunchAccount(agent, {
        accountId: account.id, savedEnv: { GEMINI_CLI_HOME: "/custom" },
      })).resolves.toEqual({ status: "unmanaged-provider", env: {}, unset: [] });
    }
    expect(reads).not.toHaveBeenCalled();
  });

  it("reports explicit provider home overrides without attributing an account or echoing the value", async () => {
    const { service } = await setup();
    const { account } = await service.addAccount("codex", "Work");
    await service.activateAccount("codex", account.id);
    for (const accountId of [undefined, account.id, SYSTEM_ACCOUNT_ID]) {
      const result = await service.resolveLaunchAccount("codex", {
        accountId, savedEnv: { CODEX_HOME: "/custom/private" },
      });
      expect(result).toEqual({ status: "overridden", env: {}, unset: [], reason: expect.stringContaining("CODEX_HOME") });
      expect(JSON.stringify(result)).not.toContain("/custom/private");
    }
    await expect(service.resolveLaunchAccount("claude", { savedEnv: { CLAUDE_CONFIG_DIR: "" } }))
      .resolves.toMatchObject({ status: "overridden" });
    const windows = await setup("win32");
    await expect(windows.service.resolveLaunchAccount("codex", { savedEnv: { Codex_Home: "D:\\custom" } }))
      .resolves.toMatchObject({ status: "overridden" });
  });

  it("reports a missing, deleted or wrong-provider account without substituting the active account", async () => {
    const { service } = await setup();
    const { account } = await service.addAccount("codex", "Deleted");
    const other = await service.addAccount("codex", "Active");
    await service.activateAccount("codex", other.account.id);
    const missing = { status: "missing", accountId: account.id, reason: expect.any(String) };
    await expect(service.resolveLaunchAccount("claude", { accountId: account.id })).resolves.toEqual(missing);
    await service.removeAccount("codex", account.id);
    await expect(service.resolveLaunchAccount("codex", { accountId: account.id })).resolves.toEqual(missing);
    await expect(service.resolveLaunchAccount("codex", { accountId: "not-found" }))
      .resolves.toEqual({ ...missing, accountId: "not-found" });
    await expect(service.resolveLaunchEnv("codex", account.id)).resolves.toBeUndefined();
  });

  it("fails closed for missing or non-directory profiles while retaining legacy launch behavior", async () => {
    const { service, dataDirectory } = await setup();
    const { account } = await service.addAccount("codex", "Work");
    await service.activateAccount("codex", account.id);
    const profile = path.join(dataDirectory, "provider-accounts", "codex", account.profileDirName);
    const unavailable = { status: "unavailable", accountId: account.id, reason: expect.any(String) };
    await fs.rm(profile, { recursive: true });
    await expect(service.resolveLaunchAccount("codex")).resolves.toEqual(unavailable);
    await expect(service.resolveLaunchEnv("codex")).resolves.toEqual({ env: { CODEX_HOME: profile }, unset: [] });
    await fs.writeFile(profile, "invalid");
    await expect(service.resolveLaunchAccount("codex", { accountId: account.id })).resolves.toEqual(unavailable);
    if (process.platform !== "win32") {
      await fs.unlink(profile);
      await fs.symlink(dataDirectory, profile, "dir");
      await expect(service.resolveLaunchAccount("codex")).resolves.toEqual(unavailable);
    }
  });

  it("reports unavailable on account store errors and retries without leaking error details", async () => {
    const { service, store } = await setup();
    vi.spyOn(store, "get").mockRejectedValueOnce(new Error("private details"));
    const result = await service.resolveLaunchAccount("codex", { accountId: "work" });
    expect(result).toEqual({ status: "unavailable", accountId: "work", reason: expect.any(String) });
    expect(JSON.stringify(result)).not.toContain("private details");
    await expect(service.resolveLaunchAccount("codex")).resolves.toMatchObject({ status: "system" });
  });

  it.each([
    "{bad JSON",
    JSON.stringify({ version: 2, activeAccounts: {}, accounts: [] }),
    JSON.stringify({ version: 1, activeAccounts: { codex: "gone" }, accounts: [] }),
    JSON.stringify({
      version: 1, activeAccounts: { codex: "work" },
      accounts: [{ provider: "codex", id: "work", label: "Work", profileDirName: "../invalid" }],
    }),
  ])("never treats damaged account state as a system login after recovery or restart (%#)", async (contents) => {
    const { service, store, dataDirectory } = await setup();
    await fs.writeFile(store.filePath, contents);
    await expect(service.resolveLaunchAccount("codex")).resolves.toMatchObject({ status: "unavailable" });
    const restarted = new ProviderAccountService({ dataDirectory, store: new ProviderAccountStore({ dataDirectory }) });
    await expect(restarted.resolveLaunchAccount("codex")).resolves.toMatchObject({ status: "unavailable" });
  });

  it("does not trust a cached profile if the on-disk selection becomes inconsistent", async () => {
    const { service, store } = await setup();
    const { account } = await service.addAccount("codex", "Work");
    await service.activateAccount("codex", account.id);
    const saved = JSON.parse(await fs.readFile(store.filePath, "utf8"));
    saved.accounts[0].profileDirName = "other";
    await fs.writeFile(store.filePath, JSON.stringify(saved));
    await expect(service.resolveLaunchAccount("codex")).resolves.toMatchObject({
      status: "unavailable", accountId: account.id,
    });
  });
});

describe("ProviderAccountService", () => {
  it("keeps polling disabled after damaged settings recovery and restart until explicitly enabled", async () => {
    const dataDirectory = await makeTempDir("moshi-pa-recovery-");
    const createService = () => new ProviderAccountService({
      store: new ProviderAccountStore({ dataDirectory }), dataDirectory,
    });
    const settingsPath = path.join(dataDirectory, "provider-accounts.json");
    await fs.writeFile(settingsPath, '{"version":1,"preferences":');
    for (const service of [createService(), createService()]) {
      expect(await service.isClaudeUsagePollingEnabled()).toBe(false);
      expect(await service.isBackgroundUsagePollingEnabled("cursor")).toBe(false);
      expect(await service.isBackgroundUsagePollingEnabled("opencode")).toBe(false);
      expect(await service.isBackgroundUsagePollingEnabled("antigravity")).toBe(false);
    }
    await createService().updatePreferences({ opencodeUsagePolling: true });
    const reopened = createService();
    expect(await reopened.isClaudeUsagePollingEnabled()).toBe(false);
    expect(await reopened.isBackgroundUsagePollingEnabled("cursor")).toBe(false);
    expect(await reopened.isBackgroundUsagePollingEnabled("opencode")).toBe(true);
    expect(await reopened.isBackgroundUsagePollingEnabled("antigravity")).toBe(false);
  });

  it("defaults quota polling to off (opt-in) and persists independent opt-ins across partial updates", async () => {
    const dir = await makeTempDir("moshi-pa-polling-");
    const pollingChanges: Array<[string, boolean]> = [];
    const createService = () => new ProviderAccountService({
      store: new ProviderAccountStore({ dataDirectory: dir }), dataDirectory: dir,
      onPollingChanged: (provider, enabled) => { pollingChanges.push([provider, enabled]); },
    });
    const service = createService();
    expect(await service.isClaudeUsagePollingEnabled()).toBe(false);
    expect(await service.isUsagePollingEnabled("claude")).toBe(false);
    expect(await service.isUsagePollingEnabled("cursor")).toBe(false);
    expect(await service.isUsagePollingEnabled("opencode")).toBe(false);
    expect(await service.isUsagePollingEnabled("antigravity")).toBe(false);
    expect(await service.isBackgroundUsagePollingEnabled("cursor")).toBe(false);
    expect(await service.isBackgroundUsagePollingEnabled("opencode")).toBe(false);
    expect(await service.isBackgroundUsagePollingEnabled("antigravity")).toBe(false);

    await service.updatePreferences({ cursorUsagePolling: true, claudeUsagePolling: true });
    const reopened = createService();
    expect((await reopened.getSnapshot()).preferences).toMatchObject({
      claudeUsagePolling: true,
      cursorUsagePolling: true,
      opencodeUsagePolling: false,
      antigravityUsagePolling: false,
    });
    expect(await reopened.isClaudeUsagePollingEnabled()).toBe(true);
    expect(await reopened.isBackgroundUsagePollingEnabled("cursor")).toBe(true);
    expect(await reopened.isBackgroundUsagePollingEnabled("opencode")).toBe(false);
    expect(await reopened.isBackgroundUsagePollingEnabled("antigravity")).toBe(false);
    expect(pollingChanges).toEqual([["cursor", true]]);

    await reopened.updatePreferences({ opencodeUsagePolling: true, antigravityUsagePolling: true });
    const updated = createService();
    expect(await updated.isUsagePollingEnabled("claude")).toBe(true);
    expect(await updated.isUsagePollingEnabled("cursor")).toBe(true);
    expect(await updated.isUsagePollingEnabled("opencode")).toBe(true);
    expect(await updated.isUsagePollingEnabled("antigravity")).toBe(true);
    expect(pollingChanges).toEqual([["cursor", true], ["opencode", true], ["antigravity", true]]);

    await updated.updatePreferences({ cursorUsagePolling: false, opencodeUsagePolling: false });
    expect(await createService().isBackgroundUsagePollingEnabled("cursor")).toBe(false);
    expect(await createService().isBackgroundUsagePollingEnabled("opencode")).toBe(false);
    expect(await createService().isBackgroundUsagePollingEnabled("antigravity")).toBe(true);
    expect(pollingChanges).toEqual([
      ["cursor", true], ["opencode", true], ["antigravity", true], ["cursor", false], ["opencode", false],
    ]);
  });

  it("probes both macOS Claude Keychain items by presence and keeps their contents out of account status", async () => {
    const dir = await makeTempDir("moshi-pa-keychain-");
    const store = new ProviderAccountStore({ dataDirectory: dir });
    const service = new ProviderAccountService({ store, dataDirectory: dir, env: () => ({}), platform: "darwin" });
    const { account } = await service.addAccount("claude", "Managed Keychain");
    const managedService = deriveClaudeKeychainService({}, path.join(dir, "provider-accounts", "claude", account.profileDirName));
    const keychain = vi.mocked(execFile);
    keychain.mockClear();
    keychain.mockImplementation((_file, _args, _options, callback) => {
      callback?.(null, "keychain item metadata", "");
      return {} as ReturnType<typeof execFile>;
    });
    const readFile = vi.spyOn(fs, "readFile").mockClear();
    try {
      await service.getSnapshot({ refresh: true, provider: "claude", probeSystemCredentials: false });
      expect(keychain).not.toHaveBeenCalled();
      const { claude } = (await service.getSnapshot({ refresh: true, provider: "claude", probeSystemCredentials: true })).providers;
      expect(claude.systemAuthenticated).toBe(true);
      expect(claude).not.toHaveProperty("systemPlan");
      expect(claude.accounts[0]?.authenticated).toBe(true);
      expect(claude.accounts[0]).not.toHaveProperty("plan");
      expect(keychain.mock.calls.map(([file, args]) => [file, args])).toEqual(expect.arrayContaining([
        ["security", ["find-generic-password", "-s", "Claude Code-credentials"]],
        ["security", ["find-generic-password", "-s", managedService]],
      ]));
      expect(keychain).toHaveBeenCalledTimes(2);
      expect(readFile).not.toHaveBeenCalled();
    } finally {
      keychain.mockReset();
    }
  });

  it("manages add, activate, rename, remove, loginCommand, preferences, resolveLaunchEnv and Keychain cleanup", async () => {
    const dir = await makeTempDir("moshi-pa-service-");
    const store = new ProviderAccountStore({ dataDirectory: dir });
    const changed: string[] = [];
    const onProfilesChanged = vi.fn();
    const deletedKeychains: string[] = [];
    let clockMs = Date.parse("2026-11-26T09:00:00.000Z");
    const probeAuth = vi.fn(async (provider: string, options: { profilePath?: string }) => ({
      authenticated: Boolean(options.profilePath) ? false : provider === "claude",
      ...(provider === "claude" && !options.profilePath ? { plan: "Max" } : {}),
    }));

    const service = new ProviderAccountService({
      store,
      dataDirectory: dir,
      onProfilesChanged,
      onChanged: (provider) => { changed.push(provider); },
      probeAuth,
      deleteClaudeKeychain: async (svc) => { deletedKeychains.push(svc); },
      now: () => new Date(clockMs),
    });

    const initial = await service.getSnapshot({ probeSystemCredentials: true });
    expect(Object.keys(initial.providers).sort()).toEqual([...accountProviderIds].sort());
    expect(initial.providers.claude).toMatchObject({
      provider: "claude",
      activeAccountId: SYSTEM_ACCOUNT_ID,
      systemAuthenticated: true,
      systemPlan: "Max",
      accounts: [],
    });
    expect(await service.getActiveAccountId("claude")).toBe(SYSTEM_ACCOUNT_ID);
    expect(await service.resolveEnvironment("claude")).toBeUndefined();
    expect(await service.resolveLaunchEnv("claude")).toBeUndefined();
    expect(await service.resolveEnvironment("gemini")).toBeUndefined();
    expect(await service.isClaudeUsagePollingEnabled()).toBe(false);

    // Rejects adding managed account for Antigravity and Devin (supportsManagedProfiles: false)
    await expect(service.addAccount("antigravity", "AGY Team")).rejects.toThrow("不支持托管配置目录");
    await expect(service.addAccount("devin", "Devin Team")).rejects.toThrow("不支持托管配置目录");

    // Add managed Claude account
    const added = await service.addAccount("claude", "Work Team");
    expect(onProfilesChanged).toHaveBeenCalledOnce();
    expect(added.account.label).toBe("Work Team");
    expect(added.account.id).toMatch(/^work-team-[0-9a-f]{8}$/u);
    const expectedProfileDir = path.join(dir, "provider-accounts", "claude", added.account.profileDirName);
    if (process.platform !== "win32") expect((await fs.stat(expectedProfileDir)).mode & 0o777).toBe(0o700);
    expect(added.loginCommand).toBe(buildDesktopManagedLoginCommand("claude", expectedProfileDir));

    // loginCommand matches addAccount result
    const cmd = await service.loginCommand("claude", added.account.id);
    expect(cmd).toEqual({ command: added.loginCommand });

    // Even before activating, resolving by explicit accountId returns the pinned profile + masked vars
    expect(await service.resolveLaunchEnv("claude", added.account.id)).toEqual({
      env: { CLAUDE_CONFIG_DIR: expectedProfileDir },
      unset: ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_SECURESTORAGE_CONFIG_DIR"],
    });
    expect(await service.resolveLaunchEnv("claude", SYSTEM_ACCOUNT_ID)).toBeUndefined();

    // Activate managed account -> resolveEnvironment & resolveLaunchEnv return CLAUDE_CONFIG_DIR and trigger onChanged
    const activated = await service.activateAccount("claude", added.account.id);
    expect(activated.providers.claude.activeAccountId).toBe(added.account.id);
    expect(await service.getActiveAccountId("claude")).toBe(added.account.id);
    expect(changed).toEqual(["claude"]);
    expect(await service.resolveEnvironment("claude")).toEqual({
      CLAUDE_CONFIG_DIR: expectedProfileDir,
    });
    expect(await service.resolveLaunchEnv("claude")).toEqual({
      env: { CLAUDE_CONFIG_DIR: expectedProfileDir },
      unset: ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_SECURESTORAGE_CONFIG_DIR"],
    });

    // Rename account
    const renamed = await service.renameAccount("claude", added.account.id, "Personal Pro");
    expect(onProfilesChanged).toHaveBeenCalledTimes(2);
    expect(renamed.providers.claude.accounts[0]?.label).toBe("Personal Pro");

    // Update preferences -> invokes onChanged("claude") only when changed
    const prefUpdated = await service.updatePreferences({
      claudeUsagePolling: true,
      claudeTerminalSwitchBehavior: "new-sessions-only",
    });
    expect(prefUpdated.preferences).toEqual({
      claudeUsagePolling: true,
      cursorUsagePolling: false,
      opencodeUsagePolling: false,
      antigravityUsagePolling: false,
      claudeTerminalSwitchBehavior: "new-sessions-only",
      autoFailoverOnUsageLimit: false,
    });
    expect(await service.isClaudeUsagePollingEnabled()).toBe(true);
    expect(changed).toEqual(["claude", "claude"]);

    // No-op preference update does not emit onChanged
    await service.updatePreferences({ claudeUsagePolling: true });
    expect(changed).toEqual(["claude", "claude"]);

    // Remove active managed account -> falls back to system, removes directory, cleans Keychain, invokes onChanged
    const afterRemove = await service.removeAccount("claude", added.account.id);
    expect(afterRemove.providers.claude.activeAccountId).toBe(SYSTEM_ACCOUNT_ID);
    expect(afterRemove.providers.claude.accounts).toEqual([]);
    await expect(fs.stat(expectedProfileDir)).rejects.toThrow();
    expect(deletedKeychains).toEqual([deriveClaudeKeychainService({}, expectedProfileDir)]);
    expect(await service.resolveEnvironment("claude")).toBeUndefined();
    expect(changed).toEqual(["claude", "claude", "claude"]);

    // Caching: refresh forces re-probe
    const callsBefore = probeAuth.mock.calls.length;
    await service.getSnapshot();
    expect(probeAuth.mock.calls.length).toBe(callsBefore);
    await service.getSnapshot({ refresh: true, provider: "codex", probeSystemCredentials: true });
    expect(probeAuth.mock.calls.length).toBe(callsBefore + 1);
    clockMs += 60_000;
    await service.getSnapshot({ refresh: true });
    expect(probeAuth.mock.calls.length).toBe(callsBefore + 1);
    await service.getSnapshot({ probeSystemCredentials: true });
    expect(probeAuth.mock.calls.length).toBe(callsBefore + 1 + accountProviderIds.length);
  });

  it("resolves CODEX_HOME and XDG_DATA_HOME for managed Codex and OpenCode accounts", async () => {
    const dir = await makeTempDir("moshi-pa-envs-");
    const store = new ProviderAccountStore({ dataDirectory: dir });
    const service = new ProviderAccountService({
      store,
      dataDirectory: dir,
      probeAuth: async () => ({ authenticated: false }),
    });

    const codex = await service.addAccount("codex", "Codex Plus");
    const opencode = await service.addAccount("opencode", "OpenCode Main");

    await service.activateAccount("codex", codex.account.id);
    await service.activateAccount("opencode", opencode.account.id);

    expect(await service.resolveLaunchEnv("codex")).toEqual({
      env: { CODEX_HOME: path.join(dir, "provider-accounts", "codex", codex.account.profileDirName) },
      unset: [],
    });
    expect(await service.resolveLaunchEnv("opencode")).toEqual({
      env: { XDG_DATA_HOME: path.join(dir, "provider-accounts", "opencode", opencode.account.profileDirName) },
      unset: ["OPENCODE_AUTH_CONTENT", "OPENCODE_API_KEY", "OPENCODE_DB"],
    });
  });

  it("rejects symlink escapes on create and delete without touching external targets", async () => {
    const dir = await makeTempDir("moshi-pa-symlink-");
    const outside = await makeTempDir("moshi-pa-outside-");
    await fs.writeFile(path.join(outside, "precious.txt"), "keep me", "utf8");

    const store = new ProviderAccountStore({ dataDirectory: dir });
    const service = new ProviderAccountService({
      store,
      dataDirectory: dir,
      probeAuth: async () => ({ authenticated: false }),
    });

    // Parent symlink escape on addAccount
    await fs.mkdir(path.join(dir, "provider-accounts"), { recursive: true });
    await fs.symlink(outside, path.join(dir, "provider-accounts", "claude"));
    await expect(service.addAccount("claude", "Escaped")).rejects.toThrow("符号链接");
    expect(await fs.readdir(outside)).toEqual(["precious.txt"]);

    // Replace symlink with real directory, create account, then replace profile dir with symlink to outside
    await fs.unlink(path.join(dir, "provider-accounts", "claude"));
    const added = await service.addAccount("claude", "Legit");
    const profileDir = path.join(dir, "provider-accounts", "claude", added.account.profileDirName);
    await fs.rm(profileDir, { recursive: true, force: true });
    await fs.symlink(outside, profileDir);

    await expect(service.removeAccount("claude", added.account.id)).rejects.toThrow("符号链接");
    // External directory and its contents must remain untouched
    expect(await fs.readFile(path.join(outside, "precious.txt"), "utf8")).toBe("keep me");
  });

  it("rolls back newly created profile directory when store persistence fails during addAccount", async () => {
    const dir = await makeTempDir("moshi-pa-rollback-");
    const store = new ProviderAccountStore({ dataDirectory: dir });
    const service = new ProviderAccountService({
      store,
      dataDirectory: dir,
      probeAuth: async () => ({ authenticated: false }),
    });

    const writeSpy = vi.spyOn(fs, "writeFile").mockRejectedValueOnce(new Error("ENOSPC: no space left on device"));
    await expect(service.addAccount("claude", "Failing Save")).rejects.toThrow(/ENOSPC/);
    writeSpy.mockRestore();

    const claudeDir = path.join(dir, "provider-accounts", "claude");
    expect(await fs.readdir(claudeDir)).toEqual([]);
    expect((await store.get()).accounts).toEqual([]);
  });

  it("uses the OpenCode login shell only for explicit system probes and isolates managed profiles", async () => {
    const dataDirectory = await makeTempDir("moshi-pa-opencode-shell-");
    const service = new ProviderAccountService({
      store: new ProviderAccountStore({ dataDirectory }), dataDirectory, env: loginEnvironment,
    });
    await service.addAccount("opencode", "Work");
    expect(openCodeQuotaEnvironment).not.toHaveBeenCalled();
    vi.mocked(openCodeQuotaEnvironment).mockResolvedValueOnce({
      HOME: dataDirectory, OPENCODE_API_KEY: "fixture-shell-key", OPENCODE_DB: ":memory:",
    });
    const snapshot = await service.getSnapshot({ provider: "opencode", refresh: true, probeSystemCredentials: true });
    expect(loginEnvironment).not.toHaveBeenCalled();
    expect(openCodeQuotaEnvironment).toHaveBeenCalledOnce();
    expect(snapshot.providers.opencode.systemAuthenticated).toBe(true);
    expect(snapshot.providers.opencode.accounts[0].authenticated).toBe(false);
    expect(JSON.stringify(snapshot)).not.toContain("fixture-shell-key");
  });

  it("recognizes inline Go credentials and only active SQLite credentials in the corresponding profile", async () => {
    const dataDirectory = await makeTempDir("moshi-pa-opencode-db-");
    const env: NodeJS.ProcessEnv = {
      HOME: dataDirectory, OPENCODE_DB: path.join(dataDirectory, "custom.db"),
      OPENCODE_AUTH_CONTENT: JSON.stringify({ "opencode-go": { type: "api", key: "fixture-inline-key" } }),
    };
    const service = new ProviderAccountService({
      store: new ProviderAccountStore({ dataDirectory }), dataDirectory, env: () => env,
    });
    const { account } = await service.addAccount("opencode", "Work");
    const managedDir = path.join(dataDirectory, "provider-accounts", "opencode", account.profileDirName, "opencode");
    await fs.mkdir(managedDir);
    const check = async (system: boolean, managed: boolean) => {
      const snapshot = await service.getSnapshot({ provider: "opencode", refresh: true, probeSystemCredentials: true });
      expect(snapshot.providers.opencode.systemAuthenticated).toBe(system);
      expect(snapshot.providers.opencode.accounts[0].authenticated).toBe(managed);
      expect(JSON.stringify(snapshot)).not.toContain("fixture-");
    };
    await check(true, false);
    delete env.OPENCODE_AUTH_CONTENT;
    const systemDb = new DatabaseSync(env.OPENCODE_DB!);
    const managedDb = new DatabaseSync(path.join(managedDir, "opencode.db"));
    try {
      for (const db of [systemDb, managedDb]) {
        db.exec("CREATE TABLE credential (integration_id TEXT, value TEXT, active INTEGER, time_created INTEGER)");
        const insert = db.prepare("INSERT INTO credential VALUES ('opencode-go', ?, ?, ?)");
        insert.run(JSON.stringify({ type: "key", key: "fixture-db-key" }), 0, 10);
        insert.run("{broken", 1, 20);
      }
      await check(false, false);
      systemDb.exec("UPDATE credential SET active = 1");
      await check(true, false);
      systemDb.exec("UPDATE credential SET active = 0");
      managedDb.exec("UPDATE credential SET active = 1");
      await check(false, true);
    } finally {
      systemDb.close();
      managedDb.close();
    }
  });

  it("detects live auth via auth.json for OpenCode (XDG_DATA_HOME) and Devin without false positives or leaking secrets", async () => {
    const dir = await makeTempDir("moshi-pa-probe-");
    const fakeHome = await makeTempDir("moshi-pa-home-");
    const store = new ProviderAccountStore({ dataDirectory: dir });

    // Prepare system credentials for Claude (file) and Codex (JWT id_token).
    await fs.mkdir(path.join(fakeHome, ".claude"), { recursive: true });
    await fs.writeFile(
      path.join(fakeHome, ".claude", ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "test-key-ant-secret-system-token",
          subscriptionType: "pro",
        },
      }),
      "utf8",
    );

    const jwtPayload = Buffer.from(
      JSON.stringify({ "https://api.openai.com/auth": { chatgpt_plan_type: "plus" } }),
      "utf8",
    ).toString("base64url");
    await fs.mkdir(path.join(fakeHome, ".codex"), { recursive: true });
    await fs.writeFile(
      path.join(fakeHome, ".codex", "auth.json"),
      JSON.stringify({ tokens: { id_token: `hdr.${jwtPayload}.sig`, access_token: "codex-secret-token" } }),
      "utf8",
    );

    // Config-only files in OpenCode/Devin directories must NOT count as authenticated
    await fs.mkdir(path.join(fakeHome, ".config", "opencode"), { recursive: true });
    await fs.writeFile(path.join(fakeHome, ".config", "opencode", "opencode.json"), '{"theme":"dark"}', "utf8");
    await fs.mkdir(path.join(fakeHome, ".local", "share", "opencode"), { recursive: true });
    await fs.writeFile(path.join(fakeHome, ".local", "share", "opencode", "auth.json"), "{broken", "utf8");

    await fs.mkdir(path.join(fakeHome, ".devin"), { recursive: true });
    await fs.writeFile(path.join(fakeHome, ".devin", "config.json"), '{"editor":"vim"}', "utf8");
    await fs.writeFile(path.join(fakeHome, ".devin", "auth.json"), "{}", "utf8");

    const keychainItems = new Set<string>();
    const hasClaudeKeychainItem = vi.fn(async (svc: string) => keychainItems.has(svc));
    let clockMs = Date.parse("2026-11-26T09:00:00.000Z");
    const service = new ProviderAccountService({
      store,
      dataDirectory: dir,
      env: () => ({ HOME: fakeHome }),
      hasClaudeKeychainItem,
      now: () => new Date(clockMs),
    });

    const claudeManaged = await service.addAccount("claude", "Keychain Account");
    const managedClaudePath = path.join(dir, "provider-accounts", "claude", claudeManaged.account.profileDirName);
    const managedKeychainService = deriveClaudeKeychainService({}, managedClaudePath);
    keychainItems.add(managedKeychainService);

    const codexManaged = await service.addAccount("codex", "Codex Team");
    const managedCodexPath = path.join(dir, "provider-accounts", "codex", codexManaged.account.profileDirName);
    await fs.writeFile(
      path.join(managedCodexPath, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "test-key-openai-secret-key", plan_type: "team" }),
      "utf8",
    );

    const opencodeManaged = await service.addAccount("opencode", "OpenCode Work");
    const managedOpenCodePath = path.join(dir, "provider-accounts", "opencode", opencodeManaged.account.profileDirName);
    await fs.mkdir(path.join(managedOpenCodePath, "opencode"), { recursive: true });
    // Non-auth config file inside managed OpenCode profile must NOT authenticate it
    await fs.writeFile(path.join(managedOpenCodePath, "opencode", "config.json"), '{"theme":"light"}', "utf8");

    await fs.writeFile(path.join(managedClaudePath, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "fixture-managed-file-token", subscriptionType: "team" } }));
    const readFile = vi.spyOn(fs, "readFile");
    vi.mocked(readCodexFile).mockClear();
    const passive = await service.getSnapshot({ refresh: true, probeSystemCredentials: false });
    for (const provider of accountProviderIds) {
      expect(passive.providers[provider].systemAuthenticated).toBe(false);
    }
    expect(passive.providers.claude.accounts[0]).toMatchObject({ authenticated: false });
    expect(passive.providers.codex.accounts[0]).toMatchObject({ authenticated: false });
    expect(hasClaudeKeychainItem).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(readCodexFile).not.toHaveBeenCalled();

    const snapBefore = await service.getSnapshot({ refresh: true, probeSystemCredentials: true });
    expect(snapBefore.providers.claude).toMatchObject({ systemAuthenticated: true, systemPlan: "Pro" });
    expect(snapBefore.providers.claude.accounts[0]?.authenticated).toBe(true);
    expect(snapBefore.providers.claude.accounts[0]).not.toHaveProperty("plan");
    expect(snapBefore.providers.codex).toMatchObject({ systemAuthenticated: true, systemPlan: "Plus" });
    expect(snapBefore.providers.codex.accounts[0]).toMatchObject({ authenticated: true, plan: "Team" });
    expect(snapBefore.providers.opencode.systemAuthenticated).toBe(false);
    expect(snapBefore.providers.opencode.accounts[0]?.authenticated).toBe(false);
    expect(snapBefore.providers.devin.systemAuthenticated).toBe(false);
    expect(readCodexFile).toHaveBeenCalledWith(path.join(managedCodexPath, "auth.json"), "utf8");

    clockMs += 60_000;
    readFile.mockClear();
    vi.mocked(readCodexFile).mockClear();
    hasClaudeKeychainItem.mockClear();
    const cached = await service.getSnapshot({ refresh: true, probeSystemCredentials: false });
    expect(cached.providers).toEqual(snapBefore.providers);
    expect(readFile).not.toHaveBeenCalled();
    expect(readCodexFile).not.toHaveBeenCalled();
    expect(hasClaudeKeychainItem).not.toHaveBeenCalled();
    readFile.mockRestore();

    // Valid auth.json in XDG_DATA_HOME/opencode/auth.json & managed profile & ~/.devin/auth.json mark them authenticated
    await fs.writeFile(
      path.join(fakeHome, ".local", "share", "opencode", "auth.json"),
      JSON.stringify({ anthropic: { type: "oauth", access: "opencode-secret-token" } }),
      "utf8",
    );
    await fs.writeFile(
      path.join(managedOpenCodePath, "opencode", "auth.json"),
      JSON.stringify({ openai: { type: "api", key: "opencode-managed-secret" } }),
      "utf8",
    );
    await fs.writeFile(
      path.join(fakeHome, ".devin", "auth.json"),
      JSON.stringify({ session: "devin-secret" }),
      "utf8",
    );

    const snapAfter = await service.getSnapshot({ refresh: true, probeSystemCredentials: true });
    expect(snapAfter.providers.opencode.systemAuthenticated).toBe(true);
    expect(snapAfter.providers.opencode.accounts[0]?.authenticated).toBe(true);
    expect(snapAfter.providers.devin.systemAuthenticated).toBe(true);

    // Ensure no secret tokens ever appear in the serialized snapshot
    const serialized = JSON.stringify(snapAfter);
    expect(serialized).not.toContain("test-key-ant-secret");
    expect(serialized).not.toContain("codex-secret-token");
    expect(serialized).not.toContain("test-key-openai-secret-key");
    expect(serialized).not.toContain("opencode-secret-token");
    expect(serialized).not.toContain("opencode-managed-secret");
    expect(serialized).not.toContain("devin-secret");
  });

  it.skipIf(process.platform === "win32")("skips managed auth paths linked outside the managed profile", async () => {
    const dataDirectory = await makeTempDir("elo-managed-auth-");
    const outside = await makeTempDir("elo-external-auth-");
    const service = new ProviderAccountService({
      store: new ProviderAccountStore({ dataDirectory }), dataDirectory, env: () => ({ HOME: dataDirectory }),
    });
    const { account } = await service.addAccount("opencode", "Work");
    const profile = path.join(dataDirectory, "provider-accounts", "opencode", account.profileDirName);
    await fs.writeFile(path.join(outside, "auth.json"), JSON.stringify({ "opencode-go": { type: "api", key: "fixture-key" } }));
    await fs.symlink(outside, path.join(profile, "opencode"), "dir");
    const readFile = vi.spyOn(fs, "readFile");

    const snapshot = await service.getSnapshot({ refresh: true, provider: "opencode", probeSystemCredentials: true });
    expect(snapshot.providers.opencode.accounts[0]).toMatchObject({ authenticated: false });
    const fetchFn = vi.fn();
    const quota = createOpenCodeRateLimitProvider({
      env: (accountId) => service.resolveEnvironment("opencode", accountId).then((env) => env ?? {}), fetchFn,
    });
    expect(await quota.fetch({ accountId: account.id })).toMatchObject({ status: "unauthenticated", windows: [] });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalledWith(path.join(outside, "auth.json"), "utf8");
    expect(readFile).not.toHaveBeenCalledWith(path.join(profile, "opencode", "auth.json"), "utf8");
  });

  it("supports Gemini managed accounts, strict oauth_creds/google_accounts probing, and GEMINI_CLI_HOME launch env masking", async () => {
    const dir = await makeTempDir("moshi-pa-gemini-");
    const fakeHome = await makeTempDir("moshi-pa-gemini-home-");
    const store = new ProviderAccountStore({ dataDirectory: dir });
    const service = new ProviderAccountService({
      store,
      dataDirectory: dir,
      env: () => ({ HOME: fakeHome }),
    });

    // Invalid/empty/arbitrary JSON in system ~/.gemini must NOT authenticate
    await fs.mkdir(path.join(fakeHome, ".gemini"), { recursive: true });
    await fs.writeFile(path.join(fakeHome, ".gemini", "oauth_creds.json"), '{"theme":"dark","access_token":"   "}', "utf8");
    await fs.writeFile(path.join(fakeHome, ".gemini", "google_accounts.json"), '{"active":"","old":["old@example.com"]}', "utf8");

    const added = await service.addAccount("gemini", "Gemini Work");
    expect(added.account.provider).toBe("gemini");
    expect(added.account.label).toBe("Gemini Work");
    const expectedProfileDir = path.join(dir, "provider-accounts", "gemini", added.account.profileDirName);
    if (process.platform !== "win32") expect((await fs.stat(expectedProfileDir)).mode & 0o777).toBe(0o700);
    expect(added.loginCommand).toBe(buildDesktopManagedLoginCommand("gemini", expectedProfileDir));

    // Explicit accountId launch env returns GEMINI_CLI_HOME + masks GEMINI_API_KEY and GOOGLE_API_KEY
    expect(await service.resolveLaunchEnv("gemini", added.account.id)).toEqual({
      env: { GEMINI_CLI_HOME: expectedProfileDir },
      unset: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    });
    expect(await service.resolveLaunchEnv("gemini", SYSTEM_ACCOUNT_ID)).toBeUndefined();
    expect(await service.resolveLaunchEnv("gemini")).toBeUndefined();

    // Activate managed Gemini account -> default resolveLaunchEnv returns GEMINI_CLI_HOME + masked API keys
    await service.activateAccount("gemini", added.account.id);
    expect(await service.resolveLaunchEnv("gemini")).toEqual({
      env: { GEMINI_CLI_HOME: expectedProfileDir },
      unset: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    });

    // Invalid/arbitrary files inside managed Gemini profile must NOT authenticate
    await fs.mkdir(path.join(expectedProfileDir, ".gemini"), { recursive: true });
    await fs.writeFile(path.join(expectedProfileDir, ".gemini", "oauth_creds.json"), "{broken", "utf8");
    await fs.writeFile(path.join(expectedProfileDir, ".gemini", "google_accounts.json"), '{"active":123}', "utf8");
    await fs.writeFile(path.join(expectedProfileDir, "oauth_creds.json"), "{}", "utf8");

    const snapInvalid = await service.getSnapshot({ refresh: true, provider: "gemini", probeSystemCredentials: true });
    expect(snapInvalid.providers.gemini.systemAuthenticated).toBe(false);
    expect(snapInvalid.providers.gemini.accounts[0]?.authenticated).toBe(false);

    // Valid system oauth_creds.json (access_token) + valid managed .gemini/oauth_creds.json (refresh_token)
    await fs.writeFile(
      path.join(fakeHome, ".gemini", "oauth_creds.json"),
      JSON.stringify({ access_token: "test-oauth-gemini-system-secret-token" }),
      "utf8",
    );
    await fs.writeFile(
      path.join(expectedProfileDir, ".gemini", "oauth_creds.json"),
      JSON.stringify({ refresh_token: "test-oauth-gemini-managed-refresh-secret" }),
      "utf8",
    );

    const snapOAuth = await service.getSnapshot({ refresh: true, provider: "gemini", probeSystemCredentials: true });
    expect(snapOAuth.providers.gemini.systemAuthenticated).toBe(true);
    expect(snapOAuth.providers.gemini.accounts[0]?.authenticated).toBe(true);
    const serializedOAuth = JSON.stringify(snapOAuth);
    expect(serializedOAuth).not.toContain("test-oauth-gemini-system-secret-token");
    expect(serializedOAuth).not.toContain("test-oauth-gemini-managed-refresh-secret");

    // Fallback <profilePath>/oauth_creds.json works when .gemini/oauth_creds.json is absent
    await fs.rm(path.join(expectedProfileDir, ".gemini", "oauth_creds.json"));
    await fs.writeFile(
      path.join(expectedProfileDir, "oauth_creds.json"),
      JSON.stringify({ access_token: "test-oauth-gemini-fallback-secret" }),
      "utf8",
    );
    const snapFallback = await service.getSnapshot({ refresh: true, provider: "gemini", probeSystemCredentials: true });
    expect(snapFallback.providers.gemini.accounts[0]?.authenticated).toBe(true);
    expect(JSON.stringify(snapFallback)).not.toContain("test-oauth-gemini-fallback-secret");

    // Valid google_accounts.json (`active` non-empty string) also authenticates without leaking email
    await fs.rm(path.join(fakeHome, ".gemini", "oauth_creds.json"));
    await fs.rm(path.join(expectedProfileDir, "oauth_creds.json"));
    await fs.writeFile(
      path.join(fakeHome, ".gemini", "google_accounts.json"),
      JSON.stringify({ active: "system-user@example.com" }),
      "utf8",
    );
    await fs.writeFile(
      path.join(expectedProfileDir, ".gemini", "google_accounts.json"),
      JSON.stringify({ active: "work-user@example.com" }),
      "utf8",
    );
    const snapAccounts = await service.getSnapshot({ refresh: true, provider: "gemini", probeSystemCredentials: true });
    expect(snapAccounts.providers.gemini.systemAuthenticated).toBe(true);
    expect(snapAccounts.providers.gemini.accounts[0]?.authenticated).toBe(true);
    expect(JSON.stringify(snapAccounts)).not.toContain("system-user@example.com");
    expect(JSON.stringify(snapAccounts)).not.toContain("work-user@example.com");
  });

  it("probes Antigravity system OAuth token strictly without leaking credentials or false positives", async () => {
    const dir = await makeTempDir("moshi-pa-agy-");
    const fakeHome = await makeTempDir("moshi-pa-agy-home-");
    const store = new ProviderAccountStore({ dataDirectory: dir });
    const service = new ProviderAccountService({
      store,
      dataDirectory: dir,
      env: () => ({ HOME: fakeHome }),
    });

    const agyDir = path.join(fakeHome, ".gemini", "antigravity-cli");
    const tokenPath = path.join(agyDir, "antigravity-oauth-token");
    await fs.mkdir(agyDir, { recursive: true });
    // Config-only files must NOT authenticate Antigravity
    await fs.writeFile(path.join(agyDir, "settings.json"), '{"theme":"dark"}', "utf8");
    await fs.writeFile(path.join(agyDir, "installation_id"), "install-123", "utf8");
    expect((await service.getSnapshot({ refresh: true, provider: "antigravity", probeSystemCredentials: true })).providers.antigravity.systemAuthenticated).toBe(false);

    // Empty, whitespace, malformed JSON, and blank-value JSON token files must NOT authenticate
    for (const invalidContent of ["", "   \n", "{broken", "{}", '{"access_token":"   "}']) {
      await fs.writeFile(tokenPath, invalidContent, "utf8");
      const snap = await service.getSnapshot({ refresh: true, provider: "antigravity", probeSystemCredentials: true });
      expect(snap.providers.antigravity.systemAuthenticated).toBe(false);
    }

    // Valid JSON OAuth token authenticates without leaking secrets
    await fs.writeFile(
      tokenPath,
      JSON.stringify({ access_token: "test-oauth-agy-secret-token", refresh_token: "test-oauth-agy-refresh" }),
      "utf8",
    );
    const snapJson = await service.getSnapshot({ refresh: true, provider: "antigravity", probeSystemCredentials: true });
    expect(snapJson.providers.antigravity).toMatchObject({
      provider: "antigravity",
      activeAccountId: SYSTEM_ACCOUNT_ID,
      systemAuthenticated: true,
      accounts: [],
    });
    expect(JSON.stringify(snapJson)).not.toContain("test-oauth-agy-secret-token");
    expect(JSON.stringify(snapJson)).not.toContain("test-oauth-agy-refresh");

    // Non-JSON opaque token string also authenticates without leaking token text
    await fs.writeFile(tokenPath, "opaque-agy-token-value", "utf8");
    const snapOpaque = await service.getSnapshot({ refresh: true, provider: "antigravity", probeSystemCredentials: true });
    expect(snapOpaque.providers.antigravity.systemAuthenticated).toBe(true);
    expect(JSON.stringify(snapOpaque)).not.toContain("opaque-agy-token-value");
  });
});
