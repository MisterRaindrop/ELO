import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { HostRecord } from "../../shared/contracts";

interface HostStoreFile {
  version: 1;
  hosts: HostRecord[];
}

export class HostStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostStoreError";
  }
}

/**
 * Persists only the non-sensitive HostRecord allowlist. Passwords and private
 * key passphrases belong in KeychainService and are referenced by authRef.
 */
export class HostStore {
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async list(): Promise<HostRecord[]> {
    await this.mutationQueue;
    return this.readAll();
  }

  async get(id: string): Promise<HostRecord | undefined> {
    const hosts = await this.list();
    return hosts.find((host) => host.id === id);
  }

  async save(host: HostRecord): Promise<HostRecord> {
    const safeHost = sanitizeHost(host);
    return this.mutate(async () => {
      const hosts = await this.readAll();
      const idIndex = hosts.findIndex((candidate) => candidate.id === safeHost.id);
      const targetIndex = hosts.findIndex((candidate) => sameSshTarget(candidate, safeHost));
      if (idIndex !== -1 && targetIndex !== -1 && idIndex !== targetIndex) {
        throw new HostStoreError("Another host already uses this SSH target");
      }
      const existingIndex = idIndex !== -1 ? idIndex : targetIndex;
      const existing = existingIndex === -1 ? undefined : hosts[existingIndex];
      const saved = existing
        ? { ...safeHost, id: existing.id, createdAt: existing.createdAt }
        : safeHost;
      const next = hosts.filter(
        (candidate) =>
          candidate.id !== saved.id && !sameSshTarget(candidate, saved),
      );
      if (existingIndex === -1) next.push(saved);
      else next.splice(Math.min(existingIndex, next.length), 0, saved);
      await this.writeAll(next);
      return { ...saved };
    });
  }

  async move(id: string, beforeHostId?: string): Promise<void> {
    return this.mutate(async () => {
      const hosts = await this.readAll();
      const sourceIndex = hosts.findIndex((host) => host.id === id);
      if (sourceIndex === -1) throw new HostStoreError("Host not found");
      if (beforeHostId === id) return;

      if (beforeHostId !== undefined && !hosts.some((host) => host.id === beforeHostId)) {
        throw new HostStoreError("Target host not found");
      }

      const [source] = hosts.splice(sourceIndex, 1);
      const targetIndex = beforeHostId === undefined
        ? hosts.length
        : hosts.findIndex((host) => host.id === beforeHostId);
      hosts.splice(targetIndex, 0, source);
      await this.writeAll(hosts);
    });
  }

  async setAutoConnect(id: string, autoConnect: boolean): Promise<HostRecord> {
    return this.mutate(async () => {
      const hosts = await this.readAll();
      const index = hosts.findIndex((host) => host.id === id);
      if (index === -1) throw new HostStoreError("Host not found");
      const updated = {
        ...hosts[index],
        autoConnect,
        updatedAt: new Date().toISOString(),
      };
      hosts[index] = updated;
      await this.writeAll(hosts);
      return { ...updated };
    });
  }

  async remove(id: string): Promise<boolean> {
    return this.mutate(async () => {
      const hosts = await this.readAll();
      const remaining = hosts.filter((host) => host.id !== id);
      if (remaining.length === hosts.length) return false;
      await this.writeAll(remaining);
      return true;
    });
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation, operation);
    this.mutationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async readAll(): Promise<HostRecord[]> {
    let source: string;
    try {
      source = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") return [];
      throw new HostStoreError("Unable to read the host configuration");
    }

    try {
      const parsed: unknown = JSON.parse(source);
      if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.hosts)) {
        throw new Error("Unsupported host store format");
      }
      return deduplicateHosts(parsed.hosts.map((host) => sanitizeHost(host)));
    } catch {
      throw new HostStoreError("The host configuration is invalid or corrupted");
    }
  }

  private async writeAll(hosts: HostRecord[]): Promise<void> {
    const parent = dirname(this.filePath);
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const data: HostStoreFile = { version: 1, hosts };

    try {
      await mkdir(parent, { recursive: true, mode: 0o700 });
      await writeFile(temporaryPath, `${JSON.stringify(data, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      await rename(temporaryPath, this.filePath);
      await chmod(this.filePath, 0o600);
    } catch {
      throw new HostStoreError("Unable to save the host configuration");
    }
  }
}

function deduplicateHosts(hosts: HostRecord[]): HostRecord[] {
  const result: HostRecord[] = [];
  for (const host of hosts) {
    if (!result.some((candidate) => sameSshTarget(candidate, host))) result.push(host);
  }
  return result;
}

function sameSshTarget(left: HostRecord, right: HostRecord): boolean {
  return (
    left.username === right.username &&
    left.address.toLowerCase() === right.address.toLowerCase() &&
    left.sshPort === right.sshPort
  );
}

function sanitizeHost(value: unknown): HostRecord {
  if (!isRecord(value)) throw new HostStoreError("Host must be an object");

  const id = requiredString(value.id, "id");
  const displayName = requiredString(value.displayName, "displayName");
  const address = requiredString(value.address, "address");
  const username = requiredString(value.username, "username");
  const createdAt = requiredString(value.createdAt, "createdAt");
  const updatedAt = requiredString(value.updatedAt, "updatedAt");
  const sshPort = value.sshPort;

  if (!Number.isInteger(sshPort) || Number(sshPort) < 1 || Number(sshPort) > 65_535) {
    throw new HostStoreError("Host sshPort must be between 1 and 65535");
  }
  if (!/^[A-Za-z0-9._-]+$/.test(username)) {
    throw new HostStoreError("Host username contains unsupported characters");
  }
  if (!/^[A-Za-z0-9._:%[\]-]+$/.test(address)) {
    throw new HostStoreError("Host address contains unsupported characters");
  }
  if (
    value.authKind !== "ssh-agent" &&
    value.authKind !== "private-key" &&
    value.authKind !== "password"
  ) {
    throw new HostStoreError("Host authKind is invalid");
  }
  if (value.preferredTransport !== "mosh" && value.preferredTransport !== "ssh") {
    throw new HostStoreError("Host preferredTransport is invalid");
  }

  const authRef = optionalString(value.authRef, "authRef");
  const privateKeyPath = optionalString(value.privateKeyPath, "privateKeyPath");
  if (value.autoConnect !== undefined && typeof value.autoConnect !== "boolean") {
    throw new HostStoreError("Host autoConnect must be a boolean");
  }
  if (value.sessionKeeper !== undefined && value.sessionKeeper !== "tmux" && value.sessionKeeper !== "daemon") {
    throw new HostStoreError("Host sessionKeeper is invalid");
  }
  return {
    id,
    displayName,
    address,
    sshPort: Number(sshPort),
    username,
    authKind: value.authKind,
    ...(authRef ? { authRef } : {}),
    ...(privateKeyPath ? { privateKeyPath } : {}),
    preferredTransport: value.preferredTransport,
    ...(value.autoConnect === undefined ? {} : { autoConnect: value.autoConnect }),
    ...(value.sessionKeeper === undefined ? {} : { sessionKeeper: value.sessionKeeper }),
    createdAt,
    updatedAt,
  };
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new HostStoreError(`Host ${field} must be a non-empty string`);
  }
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredString(value, field);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error && "code" in value;
}
