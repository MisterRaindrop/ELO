import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type {
  SecretRequestCancelInput,
  SecretRequestSubmitInput,
  SecretRequestView,
} from "../../shared/secret-requests";
import type { KeychainService } from "../hosts/keychain-service";

export interface SecretRequestCreateInput {
  callerLabel: string;
  name: string;
  label?: string;
  reason?: string;
  envVar?: string;
  ttlSeconds?: number;
}

export type SecretRequestResult =
  | {
      status: "granted";
      delivery: "file";
      path: string;
      envVar?: string;
      expiresAt: string;
      handle: string;
    }
  | {
      status: "denied" | "timeout" | "cancelled";
      reason?: string;
    };

export type SecretRequestKeychain = Pick<KeychainService, "referenceForSecretRequest" | "getSecret" | "setSecret">;

export interface SecretRequestServiceOptions {
  dataDirectory: string;
  keychain?: SecretRequestKeychain;
  onChanged?: (requests: SecretRequestView[]) => void;
  onNewRequest?: (request: SecretRequestView) => void;
  now?: () => number;
  defaultTimeoutMs?: number;
  maxPending?: number;
}

interface PendingSecretEntry {
  view: SecretRequestView;
  keychainRef?: string;
  finish: (result: SecretRequestResult) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

interface EphemeralSecretFile {
  path: string;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_MAX_PENDING = 5;
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_TTL_SECONDS = 300;
const MIN_TTL_SECONDS = 15;
const MAX_TTL_SECONDS = 3_600;
const MAX_SECRET_BYTES = 64 * 1024;
const ENV_VAR_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

function normalizeName(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("Secret name must be a non-empty string.");
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /[\0\r\n]/u.test(trimmed)) {
    throw new Error("Secret name is invalid.");
  }
  return trimmed;
}

function normalizeOptionalText(raw: unknown, maxLength: number): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") throw new Error("Expected string value.");
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLength);
}

function normalizeEnvVar(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") throw new Error("envVar must be a string.");
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!ENV_VAR_PATTERN.test(trimmed)) {
    throw new Error("envVar must be a valid environment variable identifier.");
  }
  return trimmed;
}

function normalizeTtlSeconds(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_TTL_SECONDS;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new Error("ttlSeconds must be a finite number.");
  }
  const rounded = Math.round(raw);
  return Math.max(MIN_TTL_SECONDS, Math.min(MAX_TTL_SECONDS, rounded));
}

function secureWipeFile(filePath: string): void {
  try {
    const stat = lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return;
    if (stat.size > 0) {
      const fd = openSync(filePath, "r+");
      try {
        const zeroChunk = Buffer.alloc(Math.min(stat.size, 16_384), 0);
        let written = 0;
        while (written < stat.size) {
          const remaining = stat.size - written;
          const slice = remaining >= zeroChunk.length ? zeroChunk : zeroChunk.subarray(0, remaining);
          writeFileSync(fd, slice);
          written += slice.length;
        }
        try {
          fsyncSync(fd);
        } catch {
          // Best-effort flush on filesystems that don't support fsync.
        }
      } finally {
        closeSync(fd);
      }
    }
  } catch {
    // Best-effort overwrite before unlink.
  }
  try {
    unlinkSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      // Ignore already-deleted files; swallow cleanup errors.
    }
  }
}

/**
 * Manages interactive `request_secret` requests with zero transcript leakage.
 *
 * Approved secrets are written strictly to `0600` ephemeral files under
 * `<dataDirectory>/ephemeral-secrets/<uuid>.secret` inside a `0700` directory,
 * auto-wiped with zero-overwrite on TTL expiry, and purged on startup and shutdown.
 * Secret values are NEVER returned to the MCP tool output, logs, or change notifications.
 */
export class SecretRequestService {
  readonly ephemeralDir: string;
  private readonly pending = new Map<string, PendingSecretEntry>();
  private readonly ephemeralFiles = new Map<string, EphemeralSecretFile>();
  private readonly listeners = new Set<(requests: SecretRequestView[]) => void>();
  private readonly now: () => number;
  private readonly defaultTimeoutMs: number;
  private readonly maxPending: number;
  private disposed = false;

  constructor(private readonly options: SecretRequestServiceOptions) {
    this.ephemeralDir = join(options.dataDirectory, "ephemeral-secrets");
    this.now = options.now ?? Date.now;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
    if (options.onChanged) this.listeners.add(options.onChanged);
    this.purgeEphemeralDirectory();
  }

  /** Metadata-only snapshot of pending requests; never contains any secret values. */
  list(): SecretRequestView[] {
    return [...this.pending.values()].map((entry) => ({ ...entry.view }));
  }

  subscribe(listener: (requests: SecretRequestView[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async request(input: SecretRequestCreateInput, signal?: AbortSignal): Promise<SecretRequestResult> {
    if (this.disposed) {
      return { status: "cancelled", reason: "SecretRequestService is shutting down." };
    }
    if (signal?.aborted) {
      return { status: "cancelled", reason: "Request was aborted." };
    }
    const name = normalizeName(input.name);
    const label = normalizeOptionalText(input.label, 120) ?? name;
    const reason = normalizeOptionalText(input.reason, 500);
    const envVar = normalizeEnvVar(input.envVar);
    const ttlSeconds = normalizeTtlSeconds(input.ttlSeconds);
    const callerLabel = normalizeOptionalText(input.callerLabel, 120) ?? "Agent";

    if (this.pending.size >= this.maxPending) {
      throw new Error(`Too many pending secret requests (maximum ${this.maxPending}).`);
    }

    let keychainRef: string | undefined;
    let savedKeychainAvailable = false;
    if (this.options.keychain) {
      try {
        keychainRef = this.options.keychain.referenceForSecretRequest(name);
        const existing = await this.options.keychain.getSecret(keychainRef);
        savedKeychainAvailable = typeof existing === "string" && existing.length > 0;
      } catch {
        savedKeychainAvailable = false;
      }
    }

    if (this.disposed) {
      return { status: "cancelled", reason: "SecretRequestService is shutting down." };
    }
    if (signal?.aborted) {
      return { status: "cancelled", reason: "Request was aborted." };
    }
    if (this.pending.size >= this.maxPending) {
      throw new Error(`Too many pending secret requests (maximum ${this.maxPending}).`);
    }

    const id = randomUUID();
    const createdMs = this.now();
    const view: SecretRequestView = {
      id,
      callerLabel,
      name,
      label,
      ...(reason ? { reason } : {}),
      ...(envVar ? { envVar } : {}),
      delivery: "file",
      ttlSeconds,
      createdAt: new Date(createdMs).toISOString(),
      expiresAt: new Date(createdMs + this.defaultTimeoutMs).toISOString(),
      savedKeychainAvailable,
    };

    return await new Promise<SecretRequestResult>((resolve) => {
      const finish = (result: SecretRequestResult): void => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        this.emitChanged();
        resolve(result);
      };

      const timer = setTimeout(() => {
        finish({ status: "timeout", reason: "Secret request timed out waiting for user approval." });
      }, this.defaultTimeoutMs);
      timer.unref?.();

      let cleanupAbort: (() => void) | undefined;
      if (signal) {
        const onAbort = () => finish({ status: "cancelled", reason: "Secret request was cancelled by caller." });
        signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }

      this.pending.set(id, { view, keychainRef, finish, timer, cleanupAbort });
      this.emitChanged();
      this.options.onNewRequest?.({ ...view });
    });
  }

  async submit(input: SecretRequestSubmitInput): Promise<{ resolved: true }> {
    if (!input || typeof input !== "object") {
      throw new Error("Invalid secret submission payload.");
    }
    const id = typeof input.id === "string" ? input.id.trim() : "";
    if (!id) throw new Error("Missing secret request id.");
    const entry = this.pending.get(id);
    if (!entry) throw new Error("Secret request not found or already resolved.");

    let secretValue: string;
    if (input.useSavedKeychain === true) {
      if (!this.options.keychain || !entry.keychainRef) {
        throw new Error("Keychain reuse is not available for this secret request.");
      }
      const saved = await this.options.keychain.getSecret(entry.keychainRef);
      if (!saved) {
        throw new Error("No saved Keychain secret found for this request.");
      }
      secretValue = saved;
    } else {
      if (typeof input.value !== "string" || input.value.length === 0 || input.value.includes("\0")) {
        throw new Error("Secret value must be a non-empty string without null bytes.");
      }
      if (Buffer.byteLength(input.value, "utf8") > MAX_SECRET_BYTES) {
        throw new Error("Secret value exceeds maximum supported size.");
      }
      secretValue = input.value;
      if (input.saveToKeychain === true && this.options.keychain && entry.keychainRef) {
        await this.options.keychain.setSecret(entry.keychainRef, secretValue);
      }
    }

    // Re-check pending state after any async Keychain I/O (request may have timed out or been cancelled).
    if (this.pending.get(id) !== entry) {
      throw new Error("Secret request expired or was cancelled before delivery.");
    }

    const { handle, filePath, expiresAt } = this.writeEphemeralSecret(secretValue, entry.view.ttlSeconds);
    entry.finish({
      status: "granted",
      delivery: "file",
      path: filePath,
      ...(entry.view.envVar ? { envVar: entry.view.envVar } : {}),
      expiresAt,
      handle,
    });
    return { resolved: true };
  }

  cancel(input: SecretRequestCancelInput): { resolved: true } {
    if (!input || typeof input !== "object") {
      throw new Error("Invalid secret cancel payload.");
    }
    const id = typeof input.id === "string" ? input.id.trim() : "";
    if (!id) throw new Error("Missing secret request id.");
    const entry = this.pending.get(id);
    if (!entry) throw new Error("Secret request not found or already resolved.");
    const reason = normalizeOptionalText(input.reason, 200) ?? "Denied by user.";
    entry.finish({ status: "denied", reason });
    return { resolved: true };
  }

  /** Securely wipe a single ephemeral secret file immediately by handle. */
  wipeHandle(handle: string): boolean {
    const tracked = this.ephemeralFiles.get(handle);
    if (!tracked) return false;
    this.ephemeralFiles.delete(handle);
    clearTimeout(tracked.timer);
    secureWipeFile(tracked.path);
    return true;
  }

  /** Purge all ephemeral secret files (overwriting bytes with zeros before unlink) and cancel pending requests. */
  dispose(): void {
    this.disposed = true;
    for (const entry of [...this.pending.values()]) {
      entry.finish({ status: "cancelled", reason: "Application shutting down." });
    }
    for (const [handle, tracked] of [...this.ephemeralFiles.entries()]) {
      this.ephemeralFiles.delete(handle);
      clearTimeout(tracked.timer);
      secureWipeFile(tracked.path);
    }
    this.purgeEphemeralDirectory();
  }

  private writeEphemeralSecret(
    secretValue: string,
    ttlSeconds: number,
  ): { handle: string; filePath: string; expiresAt: string } {
    mkdirSync(this.ephemeralDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      chmodSync(this.ephemeralDir, 0o700);
    }
    const handle = randomUUID();
    const filePath = join(this.ephemeralDir, `${handle}.secret`);
    const secretBuffer = Buffer.from(secretValue, "utf8");
    const fd = openSync(filePath, "wx", 0o600);
    try {
      if (process.platform !== "win32") {
        fchmodSync(fd, 0o600);
      }
      writeFileSync(fd, secretBuffer);
    } catch (error) {
      closeSync(fd);
      secretBuffer.fill(0);
      secureWipeFile(filePath);
      throw error;
    }
    closeSync(fd);
    secretBuffer.fill(0);

    const ttlMs = ttlSeconds * 1_000;
    const expiresAt = new Date(this.now() + ttlMs).toISOString();
    const timer = setTimeout(() => {
      this.ephemeralFiles.delete(handle);
      secureWipeFile(filePath);
    }, ttlMs);
    timer.unref?.();

    this.ephemeralFiles.set(handle, { path: filePath, timer });
    return { handle, filePath, expiresAt };
  }

  private purgeEphemeralDirectory(): void {
    const stat = lstatSync(this.ephemeralDir, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return;
    try {
      for (const entry of readdirSync(this.ephemeralDir)) {
        secureWipeFile(join(this.ephemeralDir, entry));
      }
    } catch {
      // Best-effort wipe before directory removal.
    }
    try {
      rmSync(this.ephemeralDir, { recursive: true, force: true });
    } catch {
      // Best-effort purge.
    }
  }

  private emitChanged(): void {
    const snapshot = this.list();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
}
