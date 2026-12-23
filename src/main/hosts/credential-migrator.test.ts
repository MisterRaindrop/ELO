import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CREDENTIAL_MIGRATION_VERSION,
  CredentialMigrationError,
  LEGACY_BACKUP_PREFIX,
  LEGACY_CREDENTIALS_FILE,
  MIGRATION_MARKER_FILE,
  formatCredentialReference,
  listLegacyCredentialBackups,
  migrateLegacySafeStorageCredentials,
  parseLegacyCredentialKey,
  readMigrationMarker,
  restoreLegacyCredentialsFromBackup,
  type CredentialSink,
  type SafeStorageDecryptor,
} from "./credential-migrator";
import { KeychainService, type ExecFileRunner } from "./keychain-service";
import type { SecretEncryption } from "./secret-store";

class NoopRunner implements ExecFileRunner {
  async run(): Promise<{ stdout: string; stderr: string }> {
    throw new Error("macOS security CLI should not be invoked in encrypted-store migration tests");
  }
}

function createMockEncryption(): SecretEncryption & {
  isEncryptionAvailable: ReturnType<typeof vi.fn<() => boolean>>;
  getSelectedStorageBackend: ReturnType<typeof vi.fn<() => string>>;
  encryptString: ReturnType<typeof vi.fn<(secret: string) => Buffer>>;
  decryptString: ReturnType<typeof vi.fn<(ciphertext: Buffer) => string>>;
} {
  const transform = (value: Buffer) => Buffer.from(value.map((byte) => byte ^ 0xa5));
  return {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => "gnome_libsecret"),
    encryptString: vi.fn((secret: string) => transform(Buffer.from(secret, "utf8"))),
    decryptString: vi.fn((ciphertext: Buffer) => transform(ciphertext).toString("utf8")),
  };
}

class MemoryCredentialSink implements CredentialSink {
  readonly store = new Map<string, string>();
  readonly setCalls: Array<{ ref: string; secret: string }> = [];
  readonly getCalls: string[] = [];

  async set(ref: string, secret: string): Promise<void> {
    this.setCalls.push({ ref, secret });
    this.store.set(ref, secret);
  }

  async get(ref: string): Promise<string | null> {
    this.getCalls.push(ref);
    return this.store.get(ref) ?? null;
  }

  async delete(ref: string): Promise<boolean> {
    return this.store.delete(ref);
  }
}

describe("credential-migrator", () => {
  let userDataPath: string;

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "elo-cred-migration-"));
  });

  afterEach(() => {
    vi.resetAllMocks();
    rmSync(userDataPath, { recursive: true, force: true });
  });

  describe.each(["linux", "win32"] as const)("migration on %s", (platform) => {
    it("migrates legacy KeychainService safeStorage entries including 164B+ long keys and preserves exact reference semantics", async () => {
      const encryption = createMockEncryption();
      const legacyKeychain = new KeychainService(new NoopRunner(), undefined, undefined, {
        platform,
        safeStorage: encryption,
        userDataPath,
      });

      const hostRef = legacyKeychain.referenceForHost("prod/eu-1", "private-key-passphrase");
      const openAiRef = legacyKeychain.referenceForAgent("openai");
      const connectorRef = legacyKeychain.referenceForConnector("gitlab", "https://code.example.com");
      const updaterRef = legacyKeychain.referenceForUpdater("github-token");

      const longOpenAiKey = `sk-proj-${"A1b2C3d4E5f6G7h8".repeat(10)}`;
      expect(longOpenAiKey.length).toBe(168);
      const veryLongPassphrase = `passphrase-${"🔑-long-utf8-segment-".repeat(20)}`;
      expect(Buffer.byteLength(veryLongPassphrase, "utf8")).toBeGreaterThan(400);

      await legacyKeychain.setSecret(hostRef, veryLongPassphrase);
      await legacyKeychain.setSecret(openAiRef, longOpenAiKey);
      await legacyKeychain.setSecret(connectorRef, "glpat-example-token");
      await legacyKeychain.setSecret(updaterRef, "ghp_example_updater_secret\r\n");

      const legacyFile = join(userDataPath, LEGACY_CREDENTIALS_FILE);
      const rawBefore = readFileSync(legacyFile);
      const sink = new MemoryCredentialSink();
      const backupsNotified: string[] = [];

      const result = await migrateLegacySafeStorageCredentials({
        userDataPath,
        decryptor: encryption,
        sink,
        platform,
        now: () => new Date("2026-12-12T07:45:00.123Z"),
        onBackupCreated: (path) => backupsNotified.push(path),
      });

      expect(result.status).toBe("migrated");
      expect(result.version).toBe(CREDENTIAL_MIGRATION_VERSION);
      expect(result.migratedCount).toBe(4);
      expect(result.migratedReferences).toEqual([connectorRef, hostRef, openAiRef, updaterRef].sort());
      expect(result.backupPath).toBe(join(userDataPath, `${LEGACY_BACKUP_PREFIX}20261212T074500.123Z`));
      expect(backupsNotified).toEqual([result.backupPath]);

      // Target sink holds exact uncorrupted values, including 168-byte OpenAI key and >400B UTF-8 secret.
      expect(sink.store.get(hostRef)).toBe(veryLongPassphrase);
      expect(sink.store.get(openAiRef)).toBe(longOpenAiKey);
      expect(sink.store.get(connectorRef)).toBe("glpat-example-token");
      expect(sink.store.get(updaterRef)).toBe("ghp_example_updater_secret\r\n");

      // Legacy file and backup both exist and contain identical raw ciphertext bytes.
      expect(readFileSync(legacyFile)).toEqual(rawBefore);
      expect(readFileSync(result.backupPath!)).toEqual(rawBefore);

      // Marker is written only after 100% verification.
      const marker = readMigrationMarker(userDataPath);
      expect(marker).toMatchObject({
        version: CREDENTIAL_MIGRATION_VERSION,
        migratedAt: "2026-12-12T07:45:00.123Z",
        migratedCount: 4,
        backupPath: result.backupPath,
      });
      expect(marker?.sourceSha256).toMatch(/^[a-f0-9]{64}$/u);

      if (platform === "linux" && process.platform !== "win32") {
        expect(statSync(result.backupPath!).mode & 0o777).toBe(0o600);
        expect(statSync(result.markerPath).mode & 0o777).toBe(0o600);
      }
    });

    it("is idempotent on re-run once the completion marker is persisted", async () => {
      const encryption = createMockEncryption();
      const legacyKeychain = new KeychainService(new NoopRunner(), undefined, undefined, {
        platform,
        safeStorage: encryption,
        userDataPath,
      });
      const ref = legacyKeychain.referenceForAgent("deepseek");
      await legacyKeychain.setSecret(ref, "sk-deepseek-idempotent-value");

      const sink = new MemoryCredentialSink();
      const first = await migrateLegacySafeStorageCredentials({
        userDataPath,
        decryptor: encryption,
        sink,
        platform,
        now: () => new Date("2026-12-12T08:00:00.000Z"),
      });
      expect(first.status).toBe("migrated");
      expect(first.migratedCount).toBe(1);

      encryption.decryptString.mockClear();
      encryption.isEncryptionAvailable.mockClear();
      sink.setCalls.length = 0;
      sink.getCalls.length = 0;

      const second = await migrateLegacySafeStorageCredentials({
        userDataPath,
        decryptor: encryption,
        sink,
        platform,
        now: () => new Date("2026-12-12T09:00:00.000Z"),
      });

      expect(second).toEqual({
        status: "already-migrated",
        version: CREDENTIAL_MIGRATION_VERSION,
        migratedCount: 1,
        migratedReferences: [],
        backupPath: first.backupPath,
        markerPath: first.markerPath,
      });
      expect(encryption.isEncryptionAvailable).not.toHaveBeenCalled();
      expect(encryption.decryptString).not.toHaveBeenCalled();
      expect(sink.setCalls).toEqual([]);
      expect(sink.getCalls).toEqual([]);
      expect(listLegacyCredentialBackups(userDataPath)).toEqual([first.backupPath]);
    });
  });

  it("aborts without writing the marker on read-back mismatch (e.g. 128-byte silent truncation of a 168-byte key)", async () => {
    const encryption = createMockEncryption();
    const legacyKeychain = new KeychainService(new NoopRunner(), undefined, undefined, {
      platform: "win32",
      safeStorage: encryption,
      userDataPath,
    });
    const openAiRef = legacyKeychain.referenceForAgent("openai");
    const longKey = `sk-proj-${"Z9y8X7w6V5u4T3s2".repeat(10)}`;
    expect(longKey.length).toBe(168);
    await legacyKeychain.setSecret(openAiRef, longKey);

    const truncatingSink: CredentialSink = {
      store: new Map<string, string>(),
      async set(ref: string, secret: string) {
        // Simulate a broken backend that silently truncates secrets to 128 bytes.
        this.store.set(ref, secret.slice(0, 128));
      },
      async get(ref: string) {
        return this.store.get(ref) ?? null;
      },
    } as CredentialSink & { store: Map<string, string> };

    let caught: unknown;
    try {
      await migrateLegacySafeStorageCredentials({
        userDataPath,
        decryptor: encryption,
        sink: truncatingSink,
        platform: "win32",
        now: () => new Date("2026-12-12T10:00:00.000Z"),
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CredentialMigrationError);
    expect(String(caught)).toMatch(/Read-back verification mismatch/u);
    // Secret must never leak into error messages.
    expect(String(caught)).not.toContain(longKey);
    expect(String(caught)).not.toContain("sk-proj-");

    // Marker must NOT exist; backup and original legacy file must both be preserved.
    expect(readMigrationMarker(userDataPath)).toBeNull();
    expect(existsSync(join(userDataPath, MIGRATION_MARKER_FILE))).toBe(false);
    expect(existsSync(join(userDataPath, LEGACY_CREDENTIALS_FILE))).toBe(true);
    expect(listLegacyCredentialBackups(userDataPath)).toHaveLength(1);
  });

  it("aborts on final full-pass read-back mismatch if a later write corrupts an earlier credential", async () => {
    const encryption = createMockEncryption();
    const legacyKeychain = new KeychainService(new NoopRunner(), undefined, undefined, {
      platform: "linux",
      safeStorage: encryption,
      userDataPath,
    });
    const refA = legacyKeychain.referenceForAgent("alpha");
    const refB = legacyKeychain.referenceForAgent("beta");
    await legacyKeychain.setSecret(refA, "secret-alpha-never-leak");
    await legacyKeychain.setSecret(refB, "secret-beta-never-leak");

    // Buggy sink with a single shared slot: immediate read-back passes for each entry,
    // but writing refB clobbers refA so the final verification pass catches it!
    let lastValue: string | null = null;
    const clobberingSink: CredentialSink = {
      set(_ref, secret) {
        lastValue = secret;
      },
      get() {
        return lastValue;
      },
    };

    await expect(
      migrateLegacySafeStorageCredentials({
        userDataPath,
        decryptor: encryption,
        sink: clobberingSink,
        platform: "linux",
      }),
    ).rejects.toThrow(/Final read-back verification mismatch/u);

    expect(readMigrationMarker(userDataPath)).toBeNull();
  });

  it("supports safe retry after a partial failure while preserving all timestamped backups", async () => {
    const encryption = createMockEncryption();
    const legacyKeychain = new KeychainService(new NoopRunner(), undefined, undefined, {
      platform: "win32",
      safeStorage: encryption,
      userDataPath,
    });
    const refA = legacyKeychain.referenceForAgent("anthropic");
    const refB = legacyKeychain.referenceForAgent("openai");
    const longOpenAiKey = `sk-proj-${"Q1w2E3r4T5y6U7i8".repeat(10)}`;
    await legacyKeychain.setSecret(refA, "sk-ant-first-secret");
    await legacyKeychain.setSecret(refB, longOpenAiKey);

    const backing = new MemoryCredentialSink();
    let failOnSecondWrite = true;
    const flakySink: CredentialSink = {
      async set(ref, secret) {
        if (failOnSecondWrite && ref === refB) {
          throw new Error(`disk full while writing ${secret}`);
        }
        await backing.set(ref, secret);
      },
      async get(ref) {
        return backing.get(ref);
      },
    };

    // Use the exact same timestamp across retry to verify collision-safe backup naming!
    const fixedClock = () => new Date("2026-12-12T11:11:11.111Z");

    let firstError: unknown;
    try {
      await migrateLegacySafeStorageCredentials({
        userDataPath,
        decryptor: encryption,
        sink: flakySink,
        platform: "win32",
        now: fixedClock,
      });
    } catch (error) {
      firstError = error;
    }

    expect(firstError).toBeInstanceOf(CredentialMigrationError);
    expect(String(firstError)).not.toContain(longOpenAiKey);
    expect(readMigrationMarker(userDataPath)).toBeNull();
    expect(backing.store.get(refA)).toBe("sk-ant-first-secret");
    expect(backing.store.has(refB)).toBe(false);

    const backupsAfterFailure = listLegacyCredentialBackups(userDataPath);
    expect(backupsAfterFailure).toHaveLength(1);
    const firstBackupBytes = readFileSync(backupsAfterFailure[0]);

    // Retry once the sink recovers.
    failOnSecondWrite = false;
    const retryResult = await migrateLegacySafeStorageCredentials({
      userDataPath,
      decryptor: encryption,
      sink: flakySink,
      platform: "win32",
      now: fixedClock,
    });

    expect(retryResult.status).toBe("migrated");
    expect(retryResult.migratedCount).toBe(2);
    expect(backing.store.get(refA)).toBe("sk-ant-first-secret");
    expect(backing.store.get(refB)).toBe(longOpenAiKey);

    // Both backups are preserved with distinct names and identical contents.
    const backupsAfterRetry = listLegacyCredentialBackups(userDataPath);
    expect(backupsAfterRetry).toHaveLength(2);
    expect(backupsAfterRetry).toContain(backupsAfterFailure[0]);
    expect(backupsAfterRetry).toContain(retryResult.backupPath);
    expect(basename(retryResult.backupPath!)).toBe(`${LEGACY_BACKUP_PREFIX}20261212T111111.111Z-1`);
    expect(readFileSync(backupsAfterFailure[0])).toEqual(firstBackupBytes);
    expect(readFileSync(retryResult.backupPath!)).toEqual(firstBackupBytes);
    expect(readMigrationMarker(userDataPath)?.version).toBe(CREDENTIAL_MIGRATION_VERSION);
  });

  it("restores encrypted-credentials.json from backup, clears the marker, preserves the backup, and allows clean re-migration", async () => {
    const encryption = createMockEncryption();
    const legacyKeychain = new KeychainService(new NoopRunner(), undefined, undefined, {
      platform: "linux",
      safeStorage: encryption,
      userDataPath,
    });
    const ref = legacyKeychain.referenceForHost("bastion-1", "password");
    await legacyKeychain.setSecret(ref, "bastion-secret-value");

    const legacyPath = join(userDataPath, LEGACY_CREDENTIALS_FILE);
    const originalBytes = readFileSync(legacyPath);

    const sink1 = new MemoryCredentialSink();
    const migrated = await migrateLegacySafeStorageCredentials({
      userDataPath,
      decryptor: encryption,
      sink: sink1,
      platform: "linux",
      now: () => new Date("2026-12-12T12:00:00.000Z"),
    });
    expect(migrated.status).toBe("migrated");
    expect(migrated.backupPath).not.toBeNull();

    // Simulate the live legacy file being removed or corrupted afterwards.
    unlinkSync(legacyPath);
    expect(existsSync(legacyPath)).toBe(false);

    const restored = restoreLegacyCredentialsFromBackup({
      userDataPath,
      platform: "linux",
    });

    expect(restored).toEqual({
      restoredFrom: migrated.backupPath,
      targetPath: legacyPath,
      entryCount: 1,
      markerRemoved: true,
    });
    expect(readFileSync(legacyPath)).toEqual(originalBytes);
    // Backup file itself is still preserved after restoration.
    expect(existsSync(migrated.backupPath!)).toBe(true);
    expect(readMigrationMarker(userDataPath)).toBeNull();

    // Re-running migration into a fresh sink works cleanly.
    const sink2 = new MemoryCredentialSink();
    const reMigrated = await migrateLegacySafeStorageCredentials({
      userDataPath,
      decryptor: encryption,
      sink: sink2,
      platform: "linux",
      now: () => new Date("2026-12-12T12:05:00.000Z"),
    });
    expect(reMigrated.status).toBe("migrated");
    expect(sink2.store.get(ref)).toBe("bastion-secret-value");
  });

  it("handles missing legacy store cleanly without requiring safeStorage availability", async () => {
    const unavailableDecryptor: SafeStorageDecryptor = {
      isEncryptionAvailable: () => false,
      decryptString: () => {
        throw new Error("should not be called");
      },
    };
    const sink = new MemoryCredentialSink();

    const first = await migrateLegacySafeStorageCredentials({
      userDataPath,
      decryptor: unavailableDecryptor,
      sink,
      platform: "linux",
      now: () => new Date("2026-12-12T13:00:00.000Z"),
    });

    expect(first).toEqual({
      status: "no-legacy-store",
      version: CREDENTIAL_MIGRATION_VERSION,
      migratedCount: 0,
      migratedReferences: [],
      backupPath: null,
      markerPath: join(userDataPath, MIGRATION_MARKER_FILE),
    });

    const second = await migrateLegacySafeStorageCredentials({
      userDataPath,
      decryptor: unavailableDecryptor,
      sink,
      platform: "linux",
    });
    expect(second.status).toBe("already-migrated");
    expect(second.migratedCount).toBe(0);
    expect(listLegacyCredentialBackups(userDataPath)).toEqual([]);
  });

  it("backs up and marks an empty legacy encrypted-credentials.json file", async () => {
    writeFileSync(join(userDataPath, LEGACY_CREDENTIALS_FILE), "{}", "utf8");
    const unavailableDecryptor: SafeStorageDecryptor = {
      isEncryptionAvailable: () => false,
      decryptString: () => {
        throw new Error("should not be called");
      },
    };
    const sink = new MemoryCredentialSink();

    const result = await migrateLegacySafeStorageCredentials({
      userDataPath,
      decryptor: unavailableDecryptor,
      sink,
      platform: "win32",
      now: () => new Date("2026-12-12T14:00:00.000Z"),
    });

    expect(result.status).toBe("migrated");
    expect(result.migratedCount).toBe(0);
    expect(result.backupPath).not.toBeNull();
    expect(readFileSync(result.backupPath!, "utf8")).toBe("{}");
  });

  it("rejects unavailable encryption or Linux fallback backends before mutating sink or creating backups", async () => {
    const encryption = createMockEncryption();
    const legacyKeychain = new KeychainService(new NoopRunner(), undefined, undefined, {
      platform: "linux",
      safeStorage: encryption,
      userDataPath,
    });
    await legacyKeychain.setSecret(legacyKeychain.referenceForAgent("codex"), "sample-secret");

    const sink = new MemoryCredentialSink();

    encryption.isEncryptionAvailable.mockReturnValue(false);
    await expect(
      migrateLegacySafeStorageCredentials({
        userDataPath,
        decryptor: encryption,
        sink,
        platform: "linux",
      }),
    ).rejects.toThrow(/Secret Service or KWallet/u);

    encryption.isEncryptionAvailable.mockReturnValue(true);
    for (const badBackend of ["basic_text", "unknown"]) {
      encryption.getSelectedStorageBackend.mockReturnValue(badBackend);
      await expect(
        migrateLegacySafeStorageCredentials({
          userDataPath,
          decryptor: encryption,
          sink,
          platform: "linux",
        }),
      ).rejects.toThrow(/Linux fallback backend/u);
    }

    expect(sink.setCalls).toEqual([]);
    expect(listLegacyCredentialBackups(userDataPath)).toEqual([]);
    expect(readMigrationMarker(userDataPath)).toBeNull();
  });

  it("rejects corrupted legacy files, invalid keys, and decryptor failures without leaking secrets", async () => {
    const encryption = createMockEncryption();
    const sink = new MemoryCredentialSink();
    const legacyPath = join(userDataPath, LEGACY_CREDENTIALS_FILE);

    writeFileSync(legacyPath, "{not valid json", "utf8");
    await expect(
      migrateLegacySafeStorageCredentials({ userDataPath, decryptor: encryption, sink, platform: "win32" }),
    ).rejects.toThrow(/invalid JSON/u);

    writeFileSync(legacyPath, JSON.stringify({ "not-a-tuple": "YWJj" }), "utf8");
    await expect(
      migrateLegacySafeStorageCredentials({ userDataPath, decryptor: encryption, sink, platform: "win32" }),
    ).rejects.toThrow(/malformed entry key/u);

    writeFileSync(
      legacyPath,
      JSON.stringify({ [JSON.stringify(["com.moshihub.credentials", "agent:x:api-key"])]: "not!base64!!" }),
      "utf8",
    );
    await expect(
      migrateLegacySafeStorageCredentials({ userDataPath, decryptor: encryption, sink, platform: "win32" }),
    ).rejects.toThrow(/invalid ciphertext/u);

    writeFileSync(
      legacyPath,
      JSON.stringify({ [JSON.stringify(["com.moshihub.credentials", "agent:x:api-key"])]: Buffer.from("abc").toString("base64") }),
      "utf8",
    );
    encryption.decryptString.mockImplementationOnce(() => {
      throw new Error("raw-secret-must-not-appear");
    });
    let decryptError: unknown;
    try {
      await migrateLegacySafeStorageCredentials({ userDataPath, decryptor: encryption, sink, platform: "win32" });
    } catch (error) {
      decryptError = error;
    }
    expect(decryptError).toBeInstanceOf(CredentialMigrationError);
    expect(String(decryptError)).not.toContain("raw-secret-must-not-appear");
    expect(sink.setCalls).toEqual([]);
    expect(readMigrationMarker(userDataPath)).toBeNull();
  });

  it("supports reference formatting and key parsing helpers", () => {
    const ref = formatCredentialReference("com.moshihub.credentials", "host/1:password");
    expect(ref).toBe("keychain://com.moshihub.credentials/host%2F1%3Apassword");
    expect(parseLegacyCredentialKey(JSON.stringify(["com.moshihub.credentials", "host/1:password"]))).toEqual({
      service: "com.moshihub.credentials",
      account: "host/1:password",
      ref,
    });
    expect(() => formatCredentialReference("com.moshihub.credentials", "bad\naccount")).toThrow(
      CredentialMigrationError,
    );
  });

  it("re-migrates when targetVersion is bumped above the persisted marker version", async () => {
    const encryption = createMockEncryption();
    const legacyKeychain = new KeychainService(new NoopRunner(), undefined, undefined, {
      platform: "win32",
      safeStorage: encryption,
      userDataPath,
    });
    const ref = legacyKeychain.referenceForMobile("pairing-key");
    await legacyKeychain.setSecret(ref, "pairing-secret-v1");

    const sink1 = new MemoryCredentialSink();
    await migrateLegacySafeStorageCredentials({
      userDataPath,
      decryptor: encryption,
      sink: sink1,
      platform: "win32",
      targetVersion: 1,
      now: () => new Date("2026-12-12T15:00:00.000Z"),
    });

    const sink2 = new MemoryCredentialSink();
    const v2 = await migrateLegacySafeStorageCredentials({
      userDataPath,
      decryptor: encryption,
      sink: sink2,
      platform: "win32",
      targetVersion: 2,
      now: () => new Date("2026-12-12T15:01:00.000Z"),
    });

    expect(v2.status).toBe("migrated");
    expect(v2.version).toBe(2);
    expect(sink2.store.get(ref)).toBe("pairing-secret-v1");
    expect(readMigrationMarker(userDataPath)?.version).toBe(2);
  });

  it("refuses to restore when no backup exists or backup content is invalid", () => {
    expect(() => restoreLegacyCredentialsFromBackup({ userDataPath })).toThrow(/No legacy credential backup/u);

    const corruptBackup = join(userDataPath, `${LEGACY_BACKUP_PREFIX}20261212T160000.000Z`);
    writeFileSync(corruptBackup, "{broken", "utf8");
    expect(() => restoreLegacyCredentialsFromBackup({ userDataPath, backupPath: corruptBackup })).toThrow(
      /invalid JSON/u,
    );
  });
});
