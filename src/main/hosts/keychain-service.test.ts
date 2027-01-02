import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CommandExecutionError,
  KeychainError,
  KeychainService,
  NodeExecFileRunner,
  type ExecFileRunner,
} from "./keychain-service";
import type { SecretEncryption } from "./secret-store";

const electron = vi.hoisted(() => ({
  app: { getPath: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: vi.fn(),
    getSelectedStorageBackend: vi.fn(),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));
vi.mock("electron", () => electron);

class RecordingRunner implements ExecFileRunner {
  calls: Array<{ file: string; args: readonly string[]; stdin?: string }> = [];
  result = { stdout: "", stderr: "" };
  error: Error | undefined;

  async run(file: string, args: readonly string[], stdin?: string) {
    this.calls.push({ file, args: [...args], stdin });
    if (this.error) throw this.error;
    return this.result;
  }
}

function macosKeychain(runner: RecordingRunner): KeychainService {
  return new KeychainService(runner, undefined, undefined, { platform: "darwin" });
}

describe("KeychainService", () => {
  it("notifies subscribers with just the reference after a successful key change", async () => {
    const runner = new RecordingRunner();
    const store = macosKeychain(runner);
    const ref = store.referenceForAgent("openai");
    const listener = vi.fn();
    const off = store.onSecretChanged(listener);
    await store.setSecret(ref, "value-one");
    await store.deleteSecret(ref);
    runner.error = new Error("locked");
    await expect(store.setSecret(ref, "value-two")).rejects.toThrow();
    off();
    runner.error = undefined;
    await store.setSecret(ref, "value-three");
    expect(listener.mock.calls).toEqual([[ref], [ref]]);
  });

  it("keeps the secret out of the macOS security argv and hex-encodes it over security -i stdin", async () => {
    const runner = new RecordingRunner();
    const keychain = macosKeychain(runner);
    const secret = "a password; $(do-not-run)";
    const reference = await keychain.setHostSecret(
      "host-1",
      "password",
      secret,
    );

    expect(reference).toBe(
      "keychain://com.moshihub.credentials/host-1%3Apassword",
    );
    expect(runner.calls).toEqual([
      {
        file: "/usr/bin/security",
        args: ["-i"],
        stdin: `add-generic-password -U -a "host-1:password" -s "com.moshihub.credentials" -X ${Buffer.from(secret, "utf8").toString("hex")}\n`,
      },
    ]);
  });

  it("supports secrets longer than macOS getpass() 128-byte limit (e.g. 164-char OpenAI sk-proj keys)", async () => {
    const runner = new RecordingRunner();
    const keychain = macosKeychain(runner);
    const longOpenAiKey = `sk-proj-${"A1b2C3d4E5f6G7h8".repeat(10)}`;
    expect(longOpenAiKey.length).toBe(168);

    const reference = keychain.referenceForAgent("openai");
    await keychain.setSecret(reference, longOpenAiKey);

    expect(runner.calls).toEqual([
      {
        file: "/usr/bin/security",
        args: ["-i"],
        stdin: `add-generic-password -U -a "agent:openai:api-key" -s "com.moshihub.credentials" -X ${Buffer.from(longOpenAiKey, "utf8").toString("hex")}\n`,
      },
    ]);
  });

  it.skipIf(process.platform !== "darwin")("passes stdin directly to the command without placing the secret in argv", async () => {
    const runner = new NodeExecFileRunner("/usr/bin/expect", 2_000);

    await expect(
      runner.run(
        "/bin/sh",
        ["-c", 'IFS= read -r line; test "$line" = "sample-secret"'],
        "sample-secret\n",
      ),
    ).resolves.toMatchObject({ stdout: "", stderr: "" });
  });

  it.skipIf(process.platform !== "darwin")("rejects multiline references that could inject extra security -i commands", async () => {
    const runner = new RecordingRunner();
    const keychain = macosKeychain(runner);

    await expect(
      keychain.setSecret("keychain://com.moshihub.credentials/acct%0Adelete-generic-password", "secret"),
    ).rejects.toBeInstanceOf(KeychainError);
    expect(runner.calls).toEqual([]);
  });

  it("rejects oversized secrets that exceed macOS security -i 4096-byte line buffer", async () => {
    const runner = new RecordingRunner();
    const keychain = macosKeychain(runner);
    const oversized = "x".repeat(2100);

    await expect(
      keychain.setSecret(keychain.referenceForAgent("openai"), oversized),
    ).rejects.toThrow(/too large/u);
    expect(runner.calls).toEqual([]);
  });

  it("reads the secret without returning security's trailing newline", async () => {
    const runner = new RecordingRunner();
    runner.result.stdout = "secret value\n";
    const keychain = macosKeychain(runner);
    const reference = keychain.referenceForHost(
      "host-1",
      "private-key-passphrase",
    );

    await expect(keychain.getSecret(reference)).resolves.toBe("secret value");
  });

  it("maps a missing Keychain item to null", async () => {
    const runner = new RecordingRunner();
    runner.error = new CommandExecutionError("not found", 44);
    const keychain = macosKeychain(runner);

    await expect(
      keychain.getSecret(keychain.referenceForHost("host-1", "password")),
    ).resolves.toBeNull();
  });

  it("does not leak a secret through a surfaced error", async () => {
    const runner = new RecordingRunner();
    const secret = "never-print-this";
    runner.error = new Error(`failed while writing ${secret}`);
    const keychain = macosKeychain(runner);

    let surfaced: unknown;
    try {
      await keychain.setHostSecret("host-1", "password", secret);
    } catch (error) {
      surfaced = error;
    }

    expect(surfaced).toBeInstanceOf(KeychainError);
    expect(String(surfaced)).not.toContain(secret);
  });

  it("generates a valid Keychain reference for auto-updater secrets", async () => {
    const runner = new RecordingRunner();
    const keychain = macosKeychain(runner);
    const reference = keychain.referenceForUpdater("github-token");

    expect(reference).toBe(
      "keychain://com.moshihub.credentials/updater%3Agithub-token",
    );

    await keychain.setSecret(reference, "test-github-test_token");
    expect(runner.calls[0]).toEqual({
      file: "/usr/bin/security",
      args: ["-i"],
      stdin: `add-generic-password -U -a "updater:github-token" -s "com.moshihub.credentials" -X ${Buffer.from("test-github-test_token", "utf8").toString("hex")}\n`,
    });

    runner.result.stdout = "test-github-test_token\n";
    await expect(keychain.getSecret(reference)).resolves.toBe("test-github-test_token");
    await expect(keychain.deleteSecret(reference)).resolves.toBe(true);
    expect(() => keychain.referenceForUpdater("bad/key")).toThrow(KeychainError);
  });
});

function mockEncryption() {
  const transform = (value: Buffer) => Buffer.from(value.map((byte) => byte ^ 0xab));
  return {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => "gnome_libsecret"),
    encryptString: vi.fn((secret: string) => transform(Buffer.from(secret))),
    decryptString: vi.fn((ciphertext: Buffer) => transform(ciphertext).toString()),
  };
}

describe.each(["linux", "win32"] as const)("encrypted credentials on %s", (platform) => {
  let dir: string;
  let runner: RecordingRunner;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "moshi-credentials-"));
    runner = new RecordingRunner();
  });

  afterEach(() => {
    expect(runner.calls).toEqual([]);
    vi.resetAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  function keychain(safeStorage: SecretEncryption, service?: string): KeychainService {
    return new KeychainService(runner, service, undefined, { platform, safeStorage, userDataPath: dir });
  }

  it("persists encrypted generic and host credentials and preserves reference semantics", async () => {
    const encryption = mockEncryption();
    const a = keychain(encryption);
    const b = keychain(encryption, "com.moshihub.other");
    const hostRef = a.referenceForHost("a/b", "private-key-passphrase");
    const genericRef = b.referenceForAgent("codex");
    const secret = "sample credential 🔑\r\n";
    expect(hostRef).toBe("keychain://com.moshihub.credentials/a%2Fb%3Aprivate-key-passphrase");
    await expect(a.getSecret(hostRef)).resolves.toBeNull();
    await expect(a.deleteSecret(hostRef)).resolves.toBe(false);
    expect(readdirSync(dir)).toEqual([]);
    await Promise.all([
      expect(a.setHostSecret("a/b", "private-key-passphrase", secret)).resolves.toBe(hostRef),
      b.setSecret(genericRef, "other"),
    ]);
    const file = join(dir, "encrypted-credentials.json");
    expect(readdirSync(dir)).toEqual(["encrypted-credentials.json"]);
    expect(readFileSync(file, "utf8")).not.toContain("sample credential");
    expect(readFileSync(file, "utf8")).not.toContain('"other"');
    if (platform === "linux" && process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    const reopened = keychain(encryption);
    await expect(reopened.getSecret(hostRef)).resolves.toBe(secret);
    await expect(reopened.getSecret(genericRef)).resolves.toBe("other");
    await reopened.setSecret(hostRef, "replacement");
    await expect(a.getSecret(hostRef)).resolves.toBe("replacement");
    await expect(a.deleteSecret(hostRef)).resolves.toBe(true);
    await expect(reopened.getSecret(hostRef)).resolves.toBeNull();
    await expect(b.getSecret(genericRef)).resolves.toBe("other");
  });

  it("resolves the default Electron encryption backend and profile lazily", async () => {
    const encryption = mockEncryption();
    electron.app.getPath.mockReturnValue(dir);
    electron.safeStorage.isEncryptionAvailable.mockImplementation(encryption.isEncryptionAvailable);
    electron.safeStorage.getSelectedStorageBackend.mockImplementation(encryption.getSelectedStorageBackend);
    electron.safeStorage.encryptString.mockImplementation(encryption.encryptString);
    electron.safeStorage.decryptString.mockImplementation(encryption.decryptString);
    const service = new KeychainService(runner, undefined, undefined, { platform });
    const ref = service.referenceForUpdater("github-token");
    expect(electron.app.getPath).not.toHaveBeenCalled();
    await service.setSecret(ref, "sample");
    await expect(service.getSecret(ref)).resolves.toBe("sample");
    expect(electron.app.getPath).toHaveBeenCalledWith("userData");
    expect(electron.safeStorage.encryptString).toHaveBeenCalledWith("sample");
    expect(electron.safeStorage.getSelectedStorageBackend).toHaveBeenCalledTimes(platform === "linux" ? 2 : 0);
  });

  it("rejects uninitialized or unavailable encryption with platform guidance", async () => {
    const encryption = mockEncryption();
    encryption.isEncryptionAvailable.mockReturnValue(false);
    const service = keychain(encryption);
    const ref = service.referenceForAgent("codex");
    const message = platform === "linux" ? /Secret Service or KWallet/ : /after Electron is ready/;
    for (const operation of [service.setSecret(ref, "sample"), service.getSecret(ref), service.deleteSecret(ref)]) {
      await expect(operation).rejects.toBeInstanceOf(KeychainError);
      await expect(operation).rejects.toThrow(message);
    }
    expect(readdirSync(dir)).toEqual([]);
    expect(encryption.encryptString).not.toHaveBeenCalled();
  });

  it("validates input and preserves existing ciphertext when a write or read fails", async () => {
    const encryption = mockEncryption();
    const service = keychain(encryption);
    const ref = service.referenceForAgent("codex");
    await expect(service.getSecret("keychain://broken")).rejects.toThrow(KeychainError);
    await expect(service.setSecret(ref, "bad\0value")).rejects.toThrow(KeychainError);
    await service.setSecret(ref, "initial");
    const file = join(dir, "encrypted-credentials.json");
    const previous = readFileSync(file, "utf8");
    encryption.encryptString.mockImplementationOnce(() => { throw new Error("sensitive input"); });
    await expect(service.setSecret(ref, "sensitive input")).rejects.toThrow(/^Unable to save the credential\./);
    expect(readFileSync(file, "utf8")).toBe(previous);
    encryption.decryptString.mockImplementationOnce(() => { throw new Error("sensitive input"); });
    await expect(service.getSecret(ref)).rejects.toThrow(/^Unable to read the credential\./);
    await expect(service.getSecret(ref)).resolves.toBe("initial");
    writeFileSync(file, "{invalid JSON");
    await expect(service.setSecret(ref, "another")).rejects.toThrow(KeychainError);
    expect(readFileSync(file, "utf8")).toBe("{invalid JSON");
  });

  it.skipIf(platform !== "linux").each(["basic_text", "unknown"])("rejects the Linux %s backend", async (backend) => {
    const encryption = mockEncryption();
    encryption.getSelectedStorageBackend.mockReturnValue(backend);
    const service = keychain(encryption);
    await expect(service.setSecret(service.referenceForAgent("codex"), "sample")).rejects.toThrow(/unlocked Secret Service/);
    expect(readdirSync(dir)).toEqual([]);
  });
});
