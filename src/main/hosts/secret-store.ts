import { randomUUID } from "node:crypto";
import { closeSync, fchmodSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export class KeychainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeychainError";
  }
}

export interface SecretEncryption {
  isEncryptionAvailable(): boolean;
  encryptString(secret: string): Buffer;
  decryptString(ciphertext: Buffer): string;
  getSelectedStorageBackend?(): string;
}

export interface SecretStoreOptions {
  platform?: NodeJS.Platform;
  safeStorage?: SecretEncryption;
  userDataPath?: string;
}

const STORE_FILE = "encrypted-credentials.json";
type Credentials = Record<string, string>;

export class EncryptedSecretStore {
  constructor(
    private readonly platform: NodeJS.Platform,
    private readonly options: SecretStoreOptions,
  ) {}

  async set(service: string, account: string, secret: string): Promise<void> {
    const { path, encryption } = await this.context();
    try {
      const entries = readCredentials(path);
      entries[JSON.stringify([service, account])] = encryption.encryptString(secret).toString("base64");
      this.write(path, entries);
    } catch {
      throw new KeychainError("Unable to save the credential. Check that the system credential store is unlocked and the ELO profile is writable.");
    }
  }

  async get(service: string, account: string): Promise<string | null> {
    const { path, encryption } = await this.context();
    try {
      const ciphertext = readCredentials(path)[JSON.stringify([service, account])];
      return ciphertext === undefined ? null : encryption.decryptString(Buffer.from(ciphertext, "base64"));
    } catch {
      throw new KeychainError("Unable to read the credential. Unlock the system credential store and use the OS account that saved it.");
    }
  }

  async delete(service: string, account: string): Promise<boolean> {
    const { path } = await this.context();
    try {
      const entries = readCredentials(path);
      const key = JSON.stringify([service, account]);
      if (!Object.hasOwn(entries, key)) return false;
      delete entries[key];
      this.write(path, entries);
      return true;
    } catch {
      throw new KeychainError("Unable to delete the credential. Check that the ELO profile is writable.");
    }
  }

  private async context(): Promise<{ path: string; encryption: SecretEncryption }> {
    if (this.platform !== "linux" && this.platform !== "win32") {
      throw new KeychainError("Encrypted credential storage is unavailable on this platform.");
    }
    try {
      const { safeStorage, userDataPath } = this.options;
      const electron = safeStorage && userDataPath ? undefined : await import("electron");
      const encryption = safeStorage ?? electron?.safeStorage;
      const directory = userDataPath ?? electron?.app?.getPath("userData");
      if (directory && encryption?.isEncryptionAvailable()) {
        // Electron can report available on Linux with a hard-coded fallback key.
        const backend = this.platform === "linux" ? encryption.getSelectedStorageBackend?.() : undefined;
        if (backend !== "basic_text" && backend !== "unknown") {
          return { path: join(directory, STORE_FILE), encryption };
        }
      }
    } catch {
      // Native bindings and profile paths may be unavailable before Electron is ready.
    }
    const action = this.platform === "linux"
      ? "Start ELO in a desktop session with an unlocked Secret Service or KWallet keyring."
      : "Start ELO in a Windows user session and retry after Electron is ready.";
    throw new KeychainError(`Encrypted credential storage is unavailable. ${action}`);
  }

  private write(path: string, entries: Credentials): void {
    // Electron holds its single-instance lock per profile. Keep the read/modify/write
    // synchronous within that process, and replace atomically for interruption safety.
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporaryPath = `${path}.${randomUUID()}.tmp`;
    const fd = openSync(temporaryPath, "wx", 0o600);
    try {
      try {
        // Windows inherits the user profile ACL. POSIX mode bits do not set that ACL.
        if (this.platform !== "win32") fchmodSync(fd, 0o600);
        writeFileSync(fd, JSON.stringify(entries));
      } finally {
        closeSync(fd);
      }
      renameSync(temporaryPath, path);
    } catch (error) {
      try { unlinkSync(temporaryPath); } catch { /* Already removed. */ }
      throw error;
    }
  }
}

function readCredentials(path: string): Credentials {
  let data: string;
  try {
    data = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const parsed: unknown = JSON.parse(data);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
      Object.values(parsed).some((value) => typeof value !== "string")) {
    throw new Error("Invalid encrypted credential file");
  }
  return parsed as Credentials;
}
