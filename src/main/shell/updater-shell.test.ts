import { describe, expect, it, vi } from "vitest";
import {
  extractCommonNameFromSubject,
  matchWindowsSignerSubject,
  OFFICIAL_APP_ID,
  OFFICIAL_PACKAGE_NAME,
  resolveUpdaterFeed,
  UpdaterShell,
  UpdaterShellError,
  verifyWindowsAuthenticodeSignature,
  type AutoUpdaterAdapter,
  type DownloadedUpdateMetadata,
  type UpdaterFeedConfig,
  type UpdaterProgressInfo,
} from "./updater-shell";

function createFakeAdapter(options: {
  available?: DownloadedUpdateMetadata | null;
  downloaded?: DownloadedUpdateMetadata;
} = {}) {
  let progressListener: ((p: UpdaterProgressInfo) => void) | undefined;
  const setFeedURL = vi.fn();
  const setAutoDownload = vi.fn();
  const setAutoInstallOnAppQuit = vi.fn();
  const checkForUpdates = vi.fn(async () =>
    options.available
      ? { isUpdateAvailable: true, updateInfo: options.available }
      : { isUpdateAvailable: false },
  );
  const downloadUpdate = vi.fn(async () => options.downloaded ?? options.available ?? undefined);
  const cancelDownload = vi.fn();
  const quitAndInstall = vi.fn();

  const adapter: AutoUpdaterAdapter = {
    setFeedURL,
    setAutoDownload,
    setAutoInstallOnAppQuit,
    checkForUpdates,
    downloadUpdate,
    cancelDownload,
    quitAndInstall,
    on: (_event, listener) => {
      progressListener = listener;
      return () => {
        progressListener = undefined;
      };
    },
  };

  return {
    adapter,
    setFeedURL,
    checkForUpdates,
    downloadUpdate,
    cancelDownload,
    quitAndInstall,
    emitProgress: (p: UpdaterProgressInfo) => progressListener?.(p),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("UpdaterShell download races", () => {
  const available = { version: "0.21.0" };

  function setupDownload() {
    const fake = createFakeAdapter({ available });
    const shell = new UpdaterShell({
      adapter: fake.adapter,
      platform: "darwin",
      explicitFeed: { provider: "generic", url: "https://updates.example.test/elo" },
    });
    return { ...fake, shell };
  }

  it("keeps the update available after a cancelled download rejects late", async () => {
    const { shell, downloadUpdate, cancelDownload, emitProgress } = setupDownload();
    await shell.checkForUpdates();
    const delayed = deferred<DownloadedUpdateMetadata>();
    downloadUpdate.mockReturnValueOnce(delayed.promise);
    const downloading = shell.downloadUpdate();
    emitProgress({ percent: 10, bytesPerSecond: 10, transferred: 10, total: 100 });
    expect(shell.getState().progress?.percent).toBe(10);

    shell.cancelDownload();
    expect(cancelDownload).toHaveBeenCalledOnce();
    const failure = expect(downloading).rejects.toThrow("aborted by adapter");
    delayed.reject(new Error("aborted by adapter"));
    await failure;
    expect(shell.getState()).toMatchObject({ status: "available", availableUpdate: available, lastError: null, progress: null });
  });

  it("discards a cancelled download that finishes while a replacement is downloading", async () => {
    const { shell, downloadUpdate } = setupDownload();
    await shell.checkForUpdates();
    const delayed = deferred<DownloadedUpdateMetadata>();
    const replacement = deferred<DownloadedUpdateMetadata>();
    downloadUpdate.mockReturnValueOnce(delayed.promise).mockReturnValueOnce(replacement.promise);
    const first = shell.downloadUpdate();
    shell.cancelDownload();
    const second = shell.downloadUpdate();

    const failure = expect(first).rejects.toMatchObject({ code: "UPDATE_DOWNLOAD_CANCELLED" });
    delayed.resolve({ version: "0.20.1" });
    await failure;
    expect(shell.getState()).toMatchObject({ status: "downloading", downloadedUpdate: null });
    replacement.resolve(available);
    await expect(second).resolves.toEqual(available);
    expect(shell.getState()).toMatchObject({ status: "downloaded", downloadedUpdate: available });
  });

  it("discards a Windows download cancelled while its signature is being verified", async () => {
    const { adapter } = createFakeAdapter({
      available,
      downloaded: { ...available, downloadedFile: "C:\\Temp\\ELO-Setup.exe" },
    });
    const verdict = deferred<{ valid: boolean }>();
    const verifyWindowsSignature = vi.fn(() => verdict.promise);
    const shell = new UpdaterShell({
      adapter,
      platform: "win32",
      explicitFeed: { provider: "generic", url: "https://updates.example.test/elo" },
      windowsPublisherNames: ["Acme Corp"],
      verifyWindowsSignature,
    });
    await shell.checkForUpdates();
    const downloading = shell.downloadUpdate();
    await vi.waitFor(() => expect(verifyWindowsSignature).toHaveBeenCalledOnce());
    shell.cancelDownload();

    const failure = expect(downloading).rejects.toMatchObject({ code: "UPDATE_DOWNLOAD_CANCELLED" });
    verdict.resolve({ valid: true });
    await failure;
    expect(shell.getState()).toMatchObject({ status: "available", downloadedUpdate: null, lastError: null });
  });

  it("skips repeated checks during download and ignores a check that began before download", async () => {
    const { shell, checkForUpdates, downloadUpdate, emitProgress } = setupDownload();
    await shell.checkForUpdates();
    const delayedCheck = deferred<{ isUpdateAvailable: boolean; updateInfo: DownloadedUpdateMetadata }>();
    const delayedDownload = deferred<DownloadedUpdateMetadata>();
    checkForUpdates.mockReturnValueOnce(delayedCheck.promise);
    downloadUpdate.mockReturnValueOnce(delayedDownload.promise);
    const checking = shell.checkForUpdates();
    const downloading = shell.downloadUpdate();

    await expect(shell.checkForUpdates()).resolves.toEqual(available);
    expect(checkForUpdates).toHaveBeenCalledTimes(2);
    delayedCheck.resolve({ isUpdateAvailable: true, updateInfo: { version: "0.22.0" } });
    await checking;
    emitProgress({ percent: 50, bytesPerSecond: 10, transferred: 50, total: 100 });
    expect(shell.getState()).toMatchObject({ status: "downloading", availableUpdate: available, progress: { percent: 50 } });
    delayedDownload.resolve(available);
    await expect(downloading).resolves.toEqual(available);
    expect(shell.getState().status).toBe("downloaded");
  });
});

describe("UpdaterShell — Audit Fix 1: Fork & Self-Hosted Feed Resolution", () => {
  it("respects a fork's package.json build.publish instead of hardcoding MisterRaindrop/ELO", () => {
    const decision = resolveUpdaterFeed({
      packageMetadata: {
        name: "acme-elo",
        build: {
          appId: "com.acme.elo",
          publish: {
            provider: "github",
            owner: "acme-corp",
            repo: "acme-elo",
            vPrefixedTagName: false,
          },
        },
      },
    });

    expect(decision.enabled).toBe(true);
    expect(decision.source).toBe("package-json");
    expect(decision.feed).toEqual({
      provider: "github",
      owner: "acme-corp",
      repo: "acme-elo",
      vPrefixedTagName: false,
    });
    expect(decision.releasesUrl).toBe("https://github.com/acme-corp/acme-elo/releases");
  });

  it("supports self-hosted HTTPS generic feeds and rejects insecure HTTP remote feeds", () => {
    const httpsDecision = resolveUpdaterFeed({
      packageMetadata: {
        name: "corp-elo",
        build: {
          appId: "com.corp.elo",
          publish: {
            provider: "generic",
            url: "https://updates.corp.internal/elo/",
            channel: "stable",
          },
        },
      },
    });
    expect(httpsDecision.enabled).toBe(true);
    expect(httpsDecision.feed).toEqual({
      provider: "generic",
      url: "https://updates.corp.internal/elo",
      channel: "stable",
    });

    const insecureDecision = resolveUpdaterFeed({
      explicitFeed: { provider: "generic", url: "http://evil.example.com/updates" } as UpdaterFeedConfig,
    });
    expect(insecureDecision.enabled).toBe(false);
    expect(insecureDecision.feed).toBeNull();
  });

  it("disables updates for unconfigured forks instead of falling back to MisterRaindrop/ELO", () => {
    const decision = resolveUpdaterFeed({
      packageMetadata: {
        name: "community-fork",
        build: {
          appId: "org.community.elo",
        },
      },
    });
    expect(decision.enabled).toBe(false);
    expect(decision.feed).toBeNull();
    expect(decision.reason).toBe("unconfigured-fork-feed");

    const { adapter, setFeedURL } = createFakeAdapter();
    const shell = new UpdaterShell({
      adapter,
      platform: "darwin",
      packageMetadata: {
        name: "community-fork",
        build: { appId: "org.community.elo" },
      },
    });
    expect(shell.getState().status).toBe("disabled");
    expect(setFeedURL).not.toHaveBeenCalled();
  });

  it("uses official GitHub feed only when official package identity matches", () => {
    const decision = resolveUpdaterFeed({
      packageMetadata: {
        name: OFFICIAL_PACKAGE_NAME,
        repository: { url: "https://github.com/MisterRaindrop/ELO.git" },
        build: { appId: OFFICIAL_APP_ID },
      },
    });
    expect(decision.enabled).toBe(true);
    expect(decision.source).toBe("official-default");
    expect(decision.feed).toEqual({
      provider: "github",
      owner: "MisterRaindrop",
      repo: "ELO",
      vPrefixedTagName: true,
    });

    const prefixCollision = resolveUpdaterFeed({
      packageMetadata: {
        name: OFFICIAL_PACKAGE_NAME,
        repository: { url: "https://github.com/MisterRaindrop/ELO-fork.git" },
        build: { appId: OFFICIAL_APP_ID },
      },
    });
    expect(prefixCollision.enabled).toBe(false);
    expect(prefixCollision.feed).toBeNull();
  });

  it("prioritizes explicitFeed and env ELO_UPDATE_FEED_URL over package.json", () => {
    const { adapter, setFeedURL } = createFakeAdapter();
    const shell = new UpdaterShell({
      adapter,
      platform: "darwin",
      env: { ELO_UPDATE_FEED_URL: "https://mirror.example.org/releases" },
      packageMetadata: {
        name: OFFICIAL_PACKAGE_NAME,
        build: {
          appId: OFFICIAL_APP_ID,
          publish: { provider: "github", owner: "MisterRaindrop", repo: "ELO" },
        },
      },
    });
    expect(shell.feedResolution.source).toBe("env");
    expect(setFeedURL).toHaveBeenCalledWith({
      provider: "generic",
      url: "https://mirror.example.org/releases",
    });
  });
});

describe("UpdaterShell — Audit Fix 2: Windows Code-Signature & publisherName Enforcement", () => {
  it("refuses Windows release auto-updates when build.win.publisherName is missing or empty", async () => {
    const { adapter, checkForUpdates, quitAndInstall } = createFakeAdapter({
      available: { version: "0.21.0" },
    });
    const shell = new UpdaterShell({
      adapter,
      platform: "win32",
      isPackaged: true,
      packageMetadata: {
        name: "acme-elo",
        build: {
          appId: "com.acme.elo",
          publish: { provider: "github", owner: "acme", repo: "elo" },
          win: {}, // Missing publisherName!
        },
      },
    });

    await expect(shell.checkForUpdates()).rejects.toMatchObject({
      code: "UNSIGNED_WINDOWS_RELEASE",
    });
    await expect(shell.downloadUpdate()).rejects.toMatchObject({
      code: "UNSIGNED_WINDOWS_RELEASE",
    });
    await expect(shell.quitAndInstall()).rejects.toMatchObject({
      code: "UNSIGNED_WINDOWS_RELEASE",
    });
    expect(checkForUpdates).not.toHaveBeenCalled();
    expect(quitAndInstall).not.toHaveBeenCalled();
  });

  it("refuses unsigned or publisher-mismatched Windows update metadata before install", async () => {
    const unsigned = createFakeAdapter({
      available: { version: "0.21.0" },
      downloaded: { version: "0.21.0" }, // Missing publisherName
    });
    const shellUnsigned = new UpdaterShell({
      adapter: unsigned.adapter,
      platform: "win32",
      isPackaged: true,
      packageMetadata: {
        name: "acme-elo",
        build: {
          appId: "com.acme.elo",
          publish: { provider: "github", owner: "acme", repo: "elo" },
          win: { publisherName: ["Acme Corp"] },
        },
      },
    });

    await shellUnsigned.checkForUpdates();
    await expect(shellUnsigned.downloadUpdate()).rejects.toMatchObject({
      code: "WINDOWS_SIGNATURE_VERIFICATION_FAILED",
    });
    await expect(shellUnsigned.quitAndInstall()).rejects.toBeInstanceOf(UpdaterShellError);
    expect(unsigned.quitAndInstall).not.toHaveBeenCalled();

    const mismatched = createFakeAdapter({
      available: { version: "0.21.0", publisherName: "Evil Signer LLC" },
      downloaded: { version: "0.21.0", publisherName: "Evil Signer LLC" },
    });
    const shellMismatched = new UpdaterShell({
      adapter: mismatched.adapter,
      platform: "win32",
      isPackaged: true,
      windowsPublisherNames: ["Acme Corp"],
      explicitFeed: { provider: "github", owner: "acme", repo: "elo" },
    });

    await shellMismatched.checkForUpdates();
    await expect(shellMismatched.downloadUpdate()).rejects.toMatchObject({
      code: "WINDOWS_SIGNATURE_VERIFICATION_FAILED",
    });
    expect(mismatched.quitAndInstall).not.toHaveBeenCalled();
  });

  it("allows Windows release install when publisherName matches and signature verification succeeds", async () => {
    const { adapter, quitAndInstall, emitProgress } = createFakeAdapter({
      available: { version: "0.21.0", publisherName: "Acme Corp", signatureVerified: true },
      downloaded: {
        version: "0.21.0",
        downloadedFile: "C:\\Temp\\ELO-Setup-0.21.0.exe",
        publisherName: "Acme Corp",
        signatureVerified: true,
      },
    });
    const verifyWindowsSignature = vi.fn(async (update, expected) => ({
      valid: expected.includes(update.publisherName ?? ""),
      publisherName: update.publisherName,
    }));

    const states: string[] = [];
    const shell = new UpdaterShell({
      adapter,
      platform: "win32",
      isPackaged: true,
      windowsPublisherNames: ["Acme Corp"],
      explicitFeed: { provider: "github", owner: "acme", repo: "elo" },
      verifyWindowsSignature,
    });
    shell.subscribe((s) => states.push(s.status));

    const available = await shell.checkForUpdates();
    expect(available?.version).toBe("0.21.0");

    const dlPromise = shell.downloadUpdate();
    emitProgress({ percent: 50, bytesPerSecond: 1024, transferred: 500, total: 1000 });
    const downloaded = await dlPromise;
    expect(downloaded.version).toBe("0.21.0");
    expect(shell.getState().status).toBe("downloaded");

    await shell.quitAndInstall({ restart: true });
    expect(verifyWindowsSignature).toHaveBeenCalledTimes(2);
    expect(quitAndInstall).toHaveBeenCalledWith({ isSilent: false, isForceRunAfter: true });
    expect(states).toContain("checking");
    expect(states).toContain("available");
    expect(states).toContain("downloading");
    expect(states).toContain("downloaded");

    shell.dispose();
  });

  it("P1-8 / P2-9: NEVER accepts feed publisherName metadata alone when downloadedFile is missing", async () => {
    const { adapter, quitAndInstall } = createFakeAdapter({
      available: { version: "0.21.0", publisherName: "Acme Corp", signatureVerified: true },
      downloaded: {
        version: "0.21.0",
        // Feed claims matching publisherName + signatureVerified, but no downloadedFile path!
        publisherName: "Acme Corp",
        signatureVerified: true,
      },
    });
    const customVerifier = vi.fn(async () => ({ valid: true, publisherName: "Acme Corp" }));

    const shell = new UpdaterShell({
      adapter,
      platform: "win32",
      isPackaged: true,
      windowsPublisherNames: ["Acme Corp"],
      explicitFeed: { provider: "github", owner: "acme", repo: "elo" },
      verifyWindowsSignature: customVerifier,
    });

    await shell.checkForUpdates();
    await expect(shell.downloadUpdate()).rejects.toMatchObject({
      code: "WINDOWS_SIGNATURE_VERIFICATION_FAILED",
    });
    expect(customVerifier).not.toHaveBeenCalled();
    expect(quitAndInstall).not.toHaveBeenCalled();
    shell.dispose();
  });

  it("P1-8 / P2-9: default OS Authenticode verifier invokes PowerShell Get-AuthenticodeSignature and fails closed", async () => {
    expect(extractCommonNameFromSubject('CN="Acme, Inc.", O="Acme, Inc.", C=US')).toBe("Acme, Inc.");
    expect(extractCommonNameFromSubject("O=Acme, CN=Acme Corp, C=US")).toBe("Acme Corp");
    expect(matchWindowsSignerSubject("CN=Acme Corp, O=Acme Corp, C=US", ["acme corp"])).toBe("Acme Corp");
    expect(matchWindowsSignerSubject("CN=Evil Corp, C=US", ["Acme Corp"])).toBeNull();

    // Missing downloadedFile fails closed
    expect(
      await verifyWindowsAuthenticodeSignature(
        { version: "1.0.0", publisherName: "Acme Corp", signatureVerified: true },
        ["Acme Corp"],
        { hostPlatform: "win32" },
      ),
    ).toMatchObject({ valid: false });

    // Non-win32 host without explicit verifier fails closed (never falls back to metadata)
    expect(
      await verifyWindowsAuthenticodeSignature(
        {
          version: "1.0.0",
          downloadedFile: "/tmp/ELO-Setup.exe",
          publisherName: "Acme Corp",
          signatureVerified: true,
        },
        ["Acme Corp"],
        { hostPlatform: "darwin" },
      ),
    ).toMatchObject({ valid: false });

    // Valid PowerShell Authenticode response with matching signer subject passes
    const execValid = vi.fn(async (file: string, args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
      expect(file).toBe("powershell.exe");
      expect(args).toContain("-NoProfile");
      expect(opts.env?.ELO_UPDATE_FILE_PATH).toBe("C:\\Temp\\ELO-Setup-1.0.0.exe");
      return {
        stdout: JSON.stringify({
          Status: "Valid",
          StatusMessage: "Signature verified.",
          Subject: 'CN="Acme Corp", O="Acme Corp", L=SF, C=US',
          Thumbprint: "ABCDEF123456",
        }),
        stderr: "",
      };
    });
    expect(
      await verifyWindowsAuthenticodeSignature(
        { version: "1.0.0", downloadedFile: "C:\\Temp\\ELO-Setup-1.0.0.exe" },
        ["Acme Corp"],
        { hostPlatform: "win32", execFileImpl: execValid },
      ),
    ).toEqual({ valid: true, publisherName: "Acme Corp" });

    // Invalid Authenticode Status (NotSigned / HashMismatch) fails closed even if subject matches
    const execNotSigned = vi.fn(async () => ({
      stdout: JSON.stringify({
        Status: "HashMismatch",
        StatusMessage: "The contents of file might have been changed.",
        Subject: "CN=Acme Corp, C=US",
      }),
      stderr: "",
    }));
    expect(
      await verifyWindowsAuthenticodeSignature(
        { version: "1.0.0", downloadedFile: "C:\\Temp\\ELO-Setup-1.0.0.exe", publisherName: "Acme Corp" },
        ["Acme Corp"],
        { hostPlatform: "win32", execFileImpl: execNotSigned },
      ),
    ).toMatchObject({ valid: false });

    // Valid signature from untrusted signer fails closed even if feed metadata claims Acme Corp
    const execWrongSigner = vi.fn(async () => ({
      stdout: JSON.stringify({
        Status: "Valid",
        StatusMessage: "Signature verified.",
        Subject: "CN=Untrusted Signer LLC, C=US",
      }),
      stderr: "",
    }));
    expect(
      await verifyWindowsAuthenticodeSignature(
        { version: "1.0.0", downloadedFile: "C:\\Temp\\ELO-Setup-1.0.0.exe", publisherName: "Acme Corp" },
        ["Acme Corp"],
        { hostPlatform: "win32", execFileImpl: execWrongSigner },
      ),
    ).toMatchObject({ valid: false, publisherName: "Untrusted Signer LLC" });
  });
});
