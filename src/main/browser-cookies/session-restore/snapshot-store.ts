// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { createHash, randomUUID } from "node:crypto";
import { renameSync, unlinkSync } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { safeStorage } from "electron";
import type { CdpCookie, SessionCookieRestoreApi } from "../contracts";

const linuxBackends = new Set(["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"]);

export const checkSecureStorage: SessionCookieRestoreApi["checkSecureStorage"] = () => {
  let backend: string = process.platform;
  try {
    const available = safeStorage.isEncryptionAvailable();
    if (process.platform === "linux") {
      backend = safeStorage.getSelectedStorageBackend?.() ?? "unknown";
      if (!linuxBackends.has(backend)) {
        return { available: false, backend, reason: "An unlocked Secret Service or KWallet keyring is required." };
      }
    }
    if (available) return { available: true, backend };
  } catch {
    // Native bindings can be unavailable before app.ready.
  }
  return { available: false, backend, reason: "The system credential store is unavailable." };
};

async function requireEncryption(): Promise<void> {
  if (!checkSecureStorage().available ||
      (safeStorage.isAsyncEncryptionAvailable && !(await safeStorage.isAsyncEncryptionAvailable()))) {
    throw new Error("Secure session storage is unavailable.");
  }
}

function isSessionRow(row: CdpCookie): boolean {
  if (!row || row.session !== true || row.partitionKeyOpaque || typeof row.name !== "string" ||
      typeof row.value !== "string" || typeof row.domain !== "string" || !row.domain ||
      typeof row.path !== "string" || !row.path.startsWith("/") || typeof row.httpOnly !== "boolean" ||
      typeof row.secure !== "boolean" || (row.sameSite !== undefined &&
        !["Strict", "Lax", "None"].includes(row.sameSite))) return false;
  try {
    const host = row.domain.replace(/^\./u, "");
    if (!host || new URL(`https://${host}`).hostname !== host) return false;
    const key = row.partitionKey;
    if (key === undefined) return true;
    const site = new URL(key.topLevelSite);
    return (site.protocol === "https:" || site.protocol === "http:") &&
      site.origin === key.topLevelSite.replace(/\/$/u, "") && typeof key.hasCrossSiteAncestor === "boolean";
  } catch {
    return false;
  }
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function removeVerified(file: string): Promise<void> {
  try {
    await unlink(file);
  } catch (error) {
    if (!missing(error)) throw error;
  }
  // lstat also sees a dangling symlink. Only ENOENT proves the entry is gone.
  try {
    await lstat(file);
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  throw new Error("Session snapshot deletion could not be verified.");
}

export class SnapshotStore {
  private readonly directory: string;

  constructor(dataDirectory: string) {
    this.directory = join(dataDirectory, "browser-cookies", "session-snapshots");
  }

  private file(partition: string): string {
    const id = createHash("sha256").update(partition).digest("hex").slice(0, 24);
    return join(this.directory, `${id}.enc`);
  }

  async read(partition: string): Promise<CdpCookie[]> {
    let ciphertext: Buffer;
    try {
      ciphertext = await readFile(this.file(partition));
    } catch (error) {
      if (missing(error)) return [];
      throw error;
    }
    await requireEncryption();
    const plaintext = safeStorage.decryptStringAsync
      ? await safeStorage.decryptStringAsync(ciphertext)
      : safeStorage.decryptString(ciphertext);
    const decoded = JSON.parse(typeof plaintext === "string" ? plaintext : plaintext.result);
    if (decoded?.version !== 1 || decoded.partition !== partition ||
        !Array.isArray(decoded.cookies) || !decoded.cookies.every(isSessionRow)) {
      throw new Error("Invalid session snapshot.");
    }
    return decoded.cookies;
  }

  async write(partition: string, cookies: CdpCookie[], current: () => boolean): Promise<void> {
    if (!current()) return;
    // A shutdown capture can overtake a stalled background read. Only the
    // commit (unlink or rename) must be indivisible with its generation check.
    if (!cookies.length) {
      try {
        unlinkSync(this.file(partition));
      } catch (error) {
        if (!missing(error)) throw error;
      }
      return;
    }
    if (!cookies.every(isSessionRow)) throw new Error("Invalid session cookie.");
    await requireEncryption();
    if (!current()) return;
    const plaintext = JSON.stringify({ version: 1, partition, cookies });
    const sealed = safeStorage.encryptStringAsync
      ? await safeStorage.encryptStringAsync(plaintext)
      : safeStorage.encryptString(plaintext);
    if (!current()) return;
    if (!Buffer.isBuffer(sealed) || sealed.length === 0) throw new Error("Session encryption failed.");

    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(this.directory)).isDirectory()) throw new Error("Invalid snapshot directory.");
    if (process.platform !== "win32") await chmod(this.directory, 0o700);
    const file = this.file(partition);
    const temporary = `${file}.${randomUUID()}.tmp`;
    const handle = await open(temporary, "wx", 0o600);
    let committed = false;
    try {
      try {
        if (process.platform !== "win32") await handle.chmod(0o600);
        await handle.writeFile(sealed);
      } finally {
        await handle.close();
      }
      if (current()) {
        renameSync(temporary, file);
        committed = true;
      }
    } finally {
      if (!committed) await unlink(temporary);
    }
  }

  remove(partition: string): Promise<void> {
    return removeVerified(this.file(partition));
  }

  private async entries(): Promise<string[]> {
    try {
      if (!(await lstat(this.directory)).isDirectory()) throw new Error("Invalid snapshot directory.");
      return (await readdir(this.directory)).filter((name) => /\.enc(?:\.[a-f0-9-]+\.tmp)?$/u.test(name));
    } catch (error) {
      if (missing(error)) return [];
      throw error;
    }
  }

  async removeAll(): Promise<void> {
    const names = await this.entries();
    const results = await Promise.allSettled(names.map((name) => removeVerified(join(this.directory, name))));
    if ((await this.entries()).length || results.some((r) => r.status === "rejected")) {
      throw new Error("Unable to remove all session snapshots.");
    }
  }
}
