import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const LEGACY_CREDENTIALS_FILE = "encrypted-credentials.json";
export const MIGRATION_MARKER_FILE = "credentials-migration.json";
export const LEGACY_BACKUP_PREFIX = `${LEGACY_CREDENTIALS_FILE}.bak.`;
export const CREDENTIAL_MIGRATION_VERSION = 1;

const REFERENCE_SCHEME = "keychain://";
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

export class CredentialMigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialMigrationError";
  }
}

export interface SafeStorageDecryptor {
  isEncryptionAvailable(): boolean;
  decryptString(ciphertext: Buffer): string;
  getSelectedStorageBackend?(): string;
}

export interface CredentialSink {
  set(ref: string, secret: string): Promise<void> | void;
  get(ref: string): Promise<string | null> | string | null;
  delete?(ref: string): Promise<boolean> | boolean;
}

export interface CredentialMigrationMarker {
  version: number;
  migratedAt: string;
  migratedCount: number;
  backupPath: string | null;
  sourceSha256: string | null;
}

export interface MigrateLegacyCredentialsOptions {
  userDataPath: string;
  decryptor: SafeStorageDecryptor;
  sink: CredentialSink;
  platform?: NodeJS.Platform;
  targetVersion?: number;
  now?: () => Date;
  onBackupCreated?: (backupPath: string) => void;
}

export interface MigrateLegacyCredentialsResult {
  status: "already-migrated" | "no-legacy-store" | "migrated";
  version: number;
  migratedCount: number;
  migratedReferences: string[];
  backupPath: string | null;
  markerPath: string;
}

export interface RestoreLegacyCredentialsOptions {
  userDataPath: string;
  backupPath?: string;
  platform?: NodeJS.Platform;
  removeMarker?: boolean;
}

export interface RestoreLegacyCredentialsResult {
  restoredFrom: string;
  targetPath: string;
  entryCount: number;
  markerRemoved: boolean;
}

interface ParsedLegacyEntry {
  service: string;
  account: string;
  ref: string;
  ciphertext: Buffer;
}

export function formatCredentialReference(service: string, account: string): string {
  if (!service || !account || /[\0\r\n]/u.test(service) || /[\0\r\n]/u.test(account)) {
    throw new CredentialMigrationError("Legacy credential entry contains an invalid service or account.");
  }
  return `${REFERENCE_SCHEME}${encodeURIComponent(service)}/${encodeURIComponent(account)}`;
}

export function parseLegacyCredentialKey(rawKey: string): { service: string; account: string; ref: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawKey);
  } catch {
    throw new CredentialMigrationError("Legacy credential file contains a malformed entry key.");
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    typeof parsed[0] !== "string" ||
    typeof parsed[1] !== "string"
  ) {
    throw new CredentialMigrationError("Legacy credential file contains an invalid entry key tuple.");
  }
  const [service, account] = parsed;
  const ref = formatCredentialReference(service, account);
  return { service, account, ref };
}

export function readMigrationMarker(userDataPath: string): CredentialMigrationMarker | null {
  const markerPath = join(userDataPath, MIGRATION_MARKER_FILE);
  let raw: string;
  try {
    raw = readFileSync(markerPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new CredentialMigrationError("Unable to read the credential migration marker.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CredentialMigrationError("Credential migration marker is corrupted.");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CredentialMigrationError("Credential migration marker is invalid.");
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.version !== "number" ||
    !Number.isSafeInteger(record.version) ||
    record.version < 1 ||
    typeof record.migratedAt !== "string" ||
    typeof record.migratedCount !== "number" ||
    !Number.isSafeInteger(record.migratedCount) ||
    record.migratedCount < 0 ||
    (record.backupPath !== null && typeof record.backupPath !== "string") ||
    (record.sourceSha256 !== null && typeof record.sourceSha256 !== "string")
  ) {
    throw new CredentialMigrationError("Credential migration marker has an invalid schema.");
  }

  return {
    version: record.version,
    migratedAt: record.migratedAt,
    migratedCount: record.migratedCount,
    backupPath: record.backupPath,
    sourceSha256: record.sourceSha256,
  };
}

export function listLegacyCredentialBackups(userDataPath: string): string[] {
  let names: string[];
  try {
    names = readdirSync(userDataPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new CredentialMigrationError("Unable to inspect legacy credential backups.");
  }

  return names
    .filter((name) => name.startsWith(LEGACY_BACKUP_PREFIX))
    .filter((name) => {
      try {
        return lstatSync(join(userDataPath, name)).isFile();
      } catch {
        return false;
      }
    })
    .sort((a, b) => compareBackupNamesDesc(a, b))
    .map((name) => join(userDataPath, name));
}

/**
 * Idempotent, crash-safe one-time migrator from Electron `safeStorage`
 * (`encrypted-credentials.json`) to an injected target `CredentialSink`.
 */
export async function migrateLegacySafeStorageCredentials(
  options: MigrateLegacyCredentialsOptions,
): Promise<MigrateLegacyCredentialsResult> {
  const {
    userDataPath,
    decryptor,
    sink,
    platform = process.platform,
    targetVersion = CREDENTIAL_MIGRATION_VERSION,
    now = () => new Date(),
    onBackupCreated,
  } = options;

  if (!userDataPath || typeof userDataPath !== "string") {
    throw new CredentialMigrationError("A valid userDataPath is required for credential migration.");
  }
  if (!Number.isSafeInteger(targetVersion) || targetVersion < 1) {
    throw new CredentialMigrationError("Migration targetVersion must be a positive integer.");
  }

  const markerPath = join(userDataPath, MIGRATION_MARKER_FILE);
  const existingMarker = readMigrationMarker(userDataPath);
  if (existingMarker && existingMarker.version >= targetVersion) {
    return {
      status: "already-migrated",
      version: existingMarker.version,
      migratedCount: existingMarker.migratedCount,
      migratedReferences: [],
      backupPath: existingMarker.backupPath,
      markerPath,
    };
  }

  const legacyPath = join(userDataPath, LEGACY_CREDENTIALS_FILE);
  let rawLegacyBytes: Buffer;
  try {
    rawLegacyBytes = readFileSync(legacyPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      const marker: CredentialMigrationMarker = {
        version: targetVersion,
        migratedAt: now().toISOString(),
        migratedCount: 0,
        backupPath: null,
        sourceSha256: null,
      };
      writeFileAtomic(markerPath, `${JSON.stringify(marker, null, 2)}\n`, platform);
      return {
        status: "no-legacy-store",
        version: targetVersion,
        migratedCount: 0,
        migratedReferences: [],
        backupPath: null,
        markerPath,
      };
    }
    throw new CredentialMigrationError("Unable to read the legacy encrypted credential store.");
  }

  const sourceSha256 = createHash("sha256").update(rawLegacyBytes).digest("hex");
  const parsedEntries = parseEncryptedCredentialsBuffer(rawLegacyBytes);

  if (parsedEntries.length > 0) {
    assertDecryptorAvailable(decryptor, platform);
  }

  // Decrypt and validate all entries before mutating the target sink so a
  // corrupted legacy store never leaves half-written credentials behind.
  const decryptedEntries: Array<{ ref: string; secret: string }> = [];
  for (const entry of parsedEntries) {
    let secret: string;
    try {
      secret = decryptor.decryptString(entry.ciphertext);
    } catch {
      throw new CredentialMigrationError(
        `Unable to decrypt legacy credential "${entry.ref}". Unlock the system credential store and retry.`,
      );
    }
    if (typeof secret !== "string" || secret.length === 0 || secret.includes("\0")) {
      throw new CredentialMigrationError(`Decrypted legacy credential "${entry.ref}" is empty or invalid.`);
    }
    decryptedEntries.push({ ref: entry.ref, secret });
  }

  // Create a collision-safe timestamped backup before writing to the sink.
  const backupPath = createTimestampedBackup(userDataPath, rawLegacyBytes, now(), platform);
  onBackupCreated?.(backupPath);

  // Write each credential and verify immediate read-back equality.
  for (const { ref, secret } of decryptedEntries) {
    try {
      await sink.set(ref, secret);
    } catch {
      throw new CredentialMigrationError(
        `Unable to write migrated credential "${ref}" to the target credential store. Migration can be retried safely.`,
      );
    }

    let verified: string | null;
    try {
      verified = await sink.get(ref);
    } catch {
      throw new CredentialMigrationError(
        `Unable to read back migrated credential "${ref}" for verification. Migration aborted before completion.`,
      );
    }

    if (verified !== secret) {
      throw new CredentialMigrationError(
        `Read-back verification mismatch for migrated credential "${ref}". Migration aborted before completion.`,
      );
    }
  }

  // Final full verification pass guarantees 100% of migrated credentials still
  // read back identically (guarding against key collisions or silent truncation).
  for (const { ref, secret } of decryptedEntries) {
    let verified: string | null;
    try {
      verified = await sink.get(ref);
    } catch {
      throw new CredentialMigrationError(
        `Unable to complete final read-back verification for "${ref}". Migration aborted before completion.`,
      );
    }
    if (verified !== secret) {
      throw new CredentialMigrationError(
        `Final read-back verification mismatch for "${ref}". Migration aborted before completion.`,
      );
    }
  }

  const marker: CredentialMigrationMarker = {
    version: targetVersion,
    migratedAt: now().toISOString(),
    migratedCount: decryptedEntries.length,
    backupPath,
    sourceSha256,
  };
  writeFileAtomic(markerPath, `${JSON.stringify(marker, null, 2)}\n`, platform);

  return {
    status: "migrated",
    version: targetVersion,
    migratedCount: decryptedEntries.length,
    migratedReferences: decryptedEntries.map((entry) => entry.ref),
    backupPath,
    markerPath,
  };
}

/**
 * Restores `encrypted-credentials.json` atomically from a validated backup and
 * optionally clears the completion marker so migration can be re-run safely.
 * The backup file itself is always preserved.
 */
export function restoreLegacyCredentialsFromBackup(
  options: RestoreLegacyCredentialsOptions,
): RestoreLegacyCredentialsResult {
  const { userDataPath, platform = process.platform, removeMarker = true } = options;
  if (!userDataPath || typeof userDataPath !== "string") {
    throw new CredentialMigrationError("A valid userDataPath is required to restore legacy credentials.");
  }

  const backupPath = options.backupPath ?? listLegacyCredentialBackups(userDataPath)[0];
  if (!backupPath) {
    throw new CredentialMigrationError("No legacy credential backup is available to restore.");
  }

  let stat;
  try {
    stat = lstatSync(backupPath);
  } catch {
    throw new CredentialMigrationError("Legacy credential backup file does not exist.");
  }
  if (!stat.isFile()) {
    throw new CredentialMigrationError("Legacy credential backup path must be a regular file.");
  }

  let backupBytes: Buffer;
  try {
    backupBytes = readFileSync(backupPath);
  } catch {
    throw new CredentialMigrationError("Unable to read the legacy credential backup file.");
  }

  const parsedEntries = parseEncryptedCredentialsBuffer(backupBytes);
  const targetPath = join(userDataPath, LEGACY_CREDENTIALS_FILE);
  writeFileAtomic(targetPath, backupBytes, platform);

  let markerRemoved = false;
  if (removeMarker) {
    const markerPath = join(userDataPath, MIGRATION_MARKER_FILE);
    try {
      unlinkSync(markerPath);
      markerRemoved = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new CredentialMigrationError("Restored backup, but failed to clear the migration marker.");
      }
    }
  }

  return {
    restoredFrom: backupPath,
    targetPath,
    entryCount: parsedEntries.length,
    markerRemoved,
  };
}

function assertDecryptorAvailable(decryptor: SafeStorageDecryptor, platform: NodeJS.Platform): void {
  if (!decryptor.isEncryptionAvailable()) {
    const action =
      platform === "linux"
        ? "Start ELO in a desktop session with an unlocked Secret Service or KWallet keyring."
        : "Start ELO in a desktop user session and retry after credential storage is ready.";
    throw new CredentialMigrationError(`Legacy encrypted credential decryption is unavailable. ${action}`);
  }
  if (platform === "linux") {
    const backend = decryptor.getSelectedStorageBackend?.();
    if (backend === "basic_text" || backend === "unknown") {
      throw new CredentialMigrationError(
        "Legacy encrypted credential decryption is unavailable with the Linux fallback backend. Unlock Secret Service or KWallet and retry.",
      );
    }
  }
}

function parseEncryptedCredentialsBuffer(raw: Buffer): ParsedLegacyEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new CredentialMigrationError("Legacy encrypted credential store contains invalid JSON.");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CredentialMigrationError("Legacy encrypted credential store must be a JSON object.");
  }

  const entries: ParsedLegacyEntry[] = [];
  const seenRefs = new Set<string>();
  for (const [rawKey, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "string" || value.length === 0 || !BASE64_PATTERN.test(value)) {
      throw new CredentialMigrationError("Legacy encrypted credential store contains an invalid ciphertext value.");
    }
    const { service, account, ref } = parseLegacyCredentialKey(rawKey);
    if (seenRefs.has(ref)) {
      throw new CredentialMigrationError(`Legacy encrypted credential store contains a duplicate entry for "${ref}".`);
    }
    seenRefs.add(ref);
    entries.push({
      service,
      account,
      ref,
      ciphertext: Buffer.from(value, "base64"),
    });
  }

  return entries.sort((a, b) => a.ref.localeCompare(b.ref));
}

function formatBackupTimestamp(date: Date): string {
  // Filesystem-safe UTC timestamp across macOS, Linux, and Windows (no colons).
  return date.toISOString().replace(/[-:]/gu, "");
}

function compareBackupNamesDesc(a: string, b: string): number {
  const suffixA = a.slice(LEGACY_BACKUP_PREFIX.length);
  const suffixB = b.slice(LEGACY_BACKUP_PREFIX.length);
  const matchA = /^([^-\s]+)(?:-(\d+))?$/u.exec(suffixA);
  const matchB = /^([^-\s]+)(?:-(\d+))?$/u.exec(suffixB);
  if (matchA && matchB) {
    const timeDiff = matchB[1].localeCompare(matchA[1]);
    if (timeDiff !== 0) return timeDiff;
    const seqA = matchA[2] ? Number(matchA[2]) : 0;
    const seqB = matchB[2] ? Number(matchB[2]) : 0;
    if (seqA !== seqB) return seqB - seqA;
  }
  return b.localeCompare(a);
}

function createTimestampedBackup(
  userDataPath: string,
  rawBytes: Buffer,
  timestampDate: Date,
  platform: NodeJS.Platform,
): string {
  mkdirSync(userDataPath, { recursive: true, mode: 0o700 });
  const baseStamp = formatBackupTimestamp(timestampDate);

  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const suffix = attempt === 0 ? baseStamp : `${baseStamp}-${attempt}`;
    const candidatePath = join(userDataPath, `${LEGACY_BACKUP_PREFIX}${suffix}`);
    let fd: number;
    try {
      fd = openSync(candidatePath, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw new CredentialMigrationError("Unable to create a backup of the legacy credential store.");
    }

    try {
      if (platform !== "win32") fchmodSync(fd, 0o600);
      writeFileSync(fd, rawBytes);
      fsyncSync(fd);
    } catch {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure after write error.
      }
      try {
        unlinkSync(candidatePath);
      } catch {
        // Best-effort cleanup of partial backup.
      }
      throw new CredentialMigrationError("Unable to write the legacy credential backup.");
    }
    closeSync(fd);
    return candidatePath;
  }

  throw new CredentialMigrationError("Unable to allocate a unique backup filename for legacy credentials.");
}

function writeFileAtomic(path: string, contents: string | Buffer, platform: NodeJS.Platform): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tempPath = `${path}.${randomUUID()}.tmp`;
  let fd: number;
  try {
    fd = openSync(tempPath, "wx", 0o600);
  } catch {
    throw new CredentialMigrationError("Unable to create a temporary file during credential migration.");
  }

  try {
    try {
      if (platform !== "win32") fchmodSync(fd, 0o600);
      writeFileSync(fd, contents);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, path);
  } catch {
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw new CredentialMigrationError("Unable to persist credential migration state.");
  }
}
