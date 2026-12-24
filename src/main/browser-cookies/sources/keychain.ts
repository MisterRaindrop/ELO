// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { execFile } from "node:child_process";
import { pbkdf2Sync } from "node:crypto";

const PBKDF2_ITERATIONS = 1003;
const PBKDF2_KEY_LENGTH = 16;
const PBKDF2_SALT = "saltysalt";
const KEYCHAIN_TIMEOUT_MS = 30_000;

export interface ChromiumEncryptionKey {
  mode: "aes-128-cbc";
  keysByVersion: Partial<Record<"v10" | "v11", Buffer>>;
}

export type KeychainCommandRunner = (
  service: string,
  account: string,
  signal?: AbortSignal,
) => Promise<string>;

export function defaultMacKeychainRunner(
  service: string,
  account: string,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile(
      "/usr/bin/security",
      ["find-generic-password", "-s", service, "-a", account, "-w"],
      {
        encoding: "utf8",
        timeout: KEYCHAIN_TIMEOUT_MS,
        maxBuffer: 16 * 1024,
        signal,
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

export function deriveMacChromiumV10Key(rawPassword: string): ChromiumEncryptionKey {
  return {
    mode: "aes-128-cbc",
    keysByVersion: {
      v10: pbkdf2Sync(rawPassword, PBKDF2_SALT, PBKDF2_ITERATIONS, PBKDF2_KEY_LENGTH, "sha1"),
    },
  };
}

/**
 * Deduplicates concurrent Keychain requests only while an operation is actively in flight,
 * releasing the secret immediately once resolved or rejected (never retained globally).
 */
export class InFlightKeychainLookup {
  private readonly pending = new Map<string, Promise<ChromiumEncryptionKey | null>>();

  constructor(private readonly runner: KeychainCommandRunner = defaultMacKeychainRunner) {}

  async getMacKey(
    service: string,
    account: string,
    signal?: AbortSignal,
  ): Promise<ChromiumEncryptionKey | null> {
    if (process.platform !== "darwin" && this.runner === defaultMacKeychainRunner) {
      return null;
    }
    const key = `${service}\0${account}`;
    const existing = this.pending.get(key);
    if (existing) return existing;

    const promise = (async (): Promise<ChromiumEncryptionKey | null> => {
      try {
        const raw = await this.runner(service, account, signal);
        if (!raw) return null;
        return deriveMacChromiumV10Key(raw);
      } catch {
        return null;
      }
    })();

    this.pending.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.pending.get(key) === promise) {
        this.pending.delete(key);
      }
    }
  }
}
