import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { normalizeAgentLaunchDefaults, STORED_ENV_VALUE, type AgentLaunchDefaults } from "../../shared/agent-launch-defaults";
import { hasEmbeddedEnvCredentials, isSecretAgentEnvVar, isSensitiveEnvKey } from "../agents/agent-launch-env";
import type { KeychainService } from "../hosts/keychain-service";

const PLAINTEXT_VERSION = 2;
const SECRET_REFERENCE_VERSION = 3;

type Secrets = {
  get(ref: string): Promise<string | undefined>;
  set(ref: string, value: string): Promise<void>;
  delete(ref: string): Promise<void>;
};

/** Adapt the profile's KeychainService to the store's logical credential slots. */
export function createAgentLaunchEnvSecrets(
  keychain: Pick<KeychainService, "getSecret" | "setSecret" | "deleteSecret">,
  service: string,
): Secrets {
  const reference = (ref: string) => `keychain://${encodeURIComponent(service)}/${encodeURIComponent(ref)}`;
  // macOS security -i has a 4096-byte command limit and KeychainService hex-encodes the payload.
  // The bound leaves room for the service and account even with the longest supported env name.
  const chunkSize = 1500;
  const chunkCount = (payload: string | null) => Number(/^chunks:([1-9][0-9]?)$/u.exec(payload ?? "")?.[1] ?? 0);

  const deleteChunks = async (ref: string, count: number): Promise<void> => {
    for (let index = 0; index < count; index += 1) await keychain.deleteSecret(reference(`${ref}:chunk:${index}`));
  };

  return {
    async get(ref) {
      let payload = await keychain.getSecret(reference(ref));
      if (payload === null) return undefined;
      const count = chunkCount(payload);
      if (count) {
        const chunks = await Promise.all(Array.from({ length: count }, (_, index) =>
          keychain.getSecret(reference(`${ref}:chunk:${index}`))));
        if (chunks.some((chunk) => chunk === null)) return undefined;
        payload = Buffer.from(chunks.join(""), "base64").toString("utf8");
      }
      const value: unknown = JSON.parse(payload);
      return typeof value === "string" ? value : undefined;
    },
    async set(ref, value) {
      const primary = reference(ref);
      // The store stages into an inactive slot. Remove any chunks left by an interrupted write.
      await deleteChunks(ref, chunkCount(await keychain.getSecret(primary)));
      const payload = JSON.stringify(value);
      if (Buffer.byteLength(payload, "utf8") <= chunkSize) {
        await keychain.setSecret(primary, payload);
        return;
      }
      const encoded = Buffer.from(payload, "utf8").toString("base64");
      const count = Math.ceil(encoded.length / chunkSize);
      // Record the count first so a failed staging operation can clean up every possible chunk.
      await keychain.setSecret(primary, `chunks:${count}`);
      for (let index = 0; index < count; index += 1) {
        await keychain.setSecret(reference(`${ref}:chunk:${index}`), encoded.slice(index * chunkSize, (index + 1) * chunkSize));
      }
    },
    async delete(ref) {
      const primary = reference(ref);
      await deleteChunks(ref, chunkCount(await keychain.getSecret(primary)));
      await keychain.deleteSecret(primary);
    },
  };
}

type StoredDefaults = {
  version: 1 | typeof PLAINTEXT_VERSION | typeof SECRET_REFERENCE_VERSION;
  settings: AgentLaunchDefaults;
};

function* environmentEntries(settings: AgentLaunchDefaults) {
  for (const [id, entry] of Object.entries(settings.agents)) {
    if (!entry.env) continue;
    for (const [name, value] of Object.entries(entry.env)) {
      yield { id, name, value, env: entry.env };
    }
  }
}

function secretRef(id: string, name: string): string {
  return `agent-launch-env:${id}:${name}`;
}

function isSecretReference(scope: string, value: string): boolean {
  return value === scope || value === `${scope}:next`;
}

function requiresKeychainInPlaintextStore(name: string, value: string): boolean {
  // Preserve the original backend-free v2 behavior for legacy names.
  return isSensitiveEnvKey(name) ? hasEmbeddedEnvCredentials(value) : isSecretAgentEnvVar(name, value);
}

/**
 * Version 3 uses scoped references in the sensitive env slots. Each key has two
 * deterministic slots so an update can stage a credential without changing the
 * value referenced by the current JSON. The atomic file rename commits the switch.
 */
export class AgentLaunchDefaultsStore {
  readonly filePath: string;
  private readonly secrets?: Secrets;
  private stored?: StoredDefaults;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly retired = new Set<string>();

  constructor(options: { dataDirectory: string; fileName?: string; secrets?: Secrets }) {
    this.filePath = path.join(options.dataDirectory, options.fileName ?? "agent-launch-defaults.json");
    this.secrets = options.secrets;
  }

  /** Existing main-process launch callers receive resolved values. */
  get(): Promise<AgentLaunchDefaults> {
    return this.getResolved();
  }

  getResolved(): Promise<AgentLaunchDefaults> {
    return this.run(async () => this.view(await this.load(), false));
  }

  /** Every env value is masked, regardless of its name or storage backend. */
  getMasked(): Promise<AgentLaunchDefaults> {
    return this.run(async () => this.view(await this.load(), true));
  }

  set(value: unknown): Promise<AgentLaunchDefaults> {
    return this.save(value, false);
  }

  setMasked(value: unknown): Promise<AgentLaunchDefaults> {
    return this.save(value, true);
  }

  updateMasked(update: (current: AgentLaunchDefaults) => AgentLaunchDefaults): Promise<AgentLaunchDefaults> {
    return this.run(async () => {
      const previous = this.stored ??= await this.read();
      const next = normalizeAgentLaunchDefaults(update(await this.view(previous, true)));
      return this.view(await this.commit(next, previous), true);
    });
  }

  private save(value: unknown, masked: boolean): Promise<AgentLaunchDefaults> {
    const next = normalizeAgentLaunchDefaults(value);
    return this.run(async () => {
      const previous = this.stored ??= await this.read();
      return this.view(await this.commit(next, previous), masked);
    });
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(operation);
    this.queue = pending.catch(() => undefined);
    return pending;
  }

  private async view(stored: StoredDefaults, masked: boolean): Promise<AgentLaunchDefaults> {
    const secrets = this.secrets;
    const settings = structuredClone(stored.settings);
    const reads: Promise<void>[] = [];
    for (const { id, name, value, env } of environmentEntries(settings)) {
      if (masked) {
        env[name] = STORED_ENV_VALUE;
      } else if (stored.version === SECRET_REFERENCE_VERSION && isSecretReference(secretRef(id, name), value)) {
        reads.push(Promise.resolve().then(() => secrets?.get(value)).catch(() => undefined).then((secret) => {
          if (secret === undefined) delete env[name];
          else env[name] = secret;
        }));
      }
    }
    await Promise.all(reads);
    return normalizeAgentLaunchDefaults(settings);
  }

  private async load(): Promise<StoredDefaults> {
    const stored = this.stored ??= await this.read();
    await this.cleanup();
    const entries = Array.from(environmentEntries(stored.settings));
    if (this.secrets && entries.some(({ id, name, value }) =>
      isSecretAgentEnvVar(name, value)
      && !(stored.version === SECRET_REFERENCE_VERSION && isSecretReference(secretRef(id, name), value)),
    )) {
      try {
        return await this.commit(await this.view(stored, true), stored);
      } catch {
        // Keep the existing file and launch values intact if migration cannot commit.
        // The next read or save can retry. Masked readers still get names only.
        return stored;
      }
    }
    if (stored.version === 1 && !entries.some(({ name, value }) => requiresKeychainInPlaintextStore(name, value))) {
      return this.commit(structuredClone(stored.settings), stored);
    }
    return stored;
  }

  private async commit(next: AgentLaunchDefaults, previous: StoredDefaults): Promise<StoredDefaults> {
    const secrets = this.secrets;
    const wasProtected = previous.version === SECRET_REFERENCE_VERSION;
    const storageRequired = "Credential storage is required to change Agent launch defaults";
    if (wasProtected && !secrets) throw new Error(storageRequired);

    const oldValues = new Map<string, string>();
    const obsolete = new Set<string>();
    for (const { id, name, value } of environmentEntries(previous.settings)) {
      const scope = secretRef(id, name);
      oldValues.set(scope, value);
      if (wasProtected && isSecretReference(scope, value)) obsolete.add(value);
    }

    const writes = new Map<string, string>();
    for (const { id, name, value, env } of environmentEntries(next)) {
      const scope = secretRef(id, name);
      const oldValue = oldValues.get(scope);
      const oldRef = wasProtected && oldValue !== undefined && isSecretReference(scope, oldValue) ? oldValue : undefined;
      const nextValue = value === STORED_ENV_VALUE ? oldValue : value;
      if (nextValue === undefined) {
        delete env[name];
      } else if (oldRef && value === STORED_ENV_VALUE) {
        env[name] = oldRef;
        obsolete.delete(oldRef);
      } else if (secrets && (isSecretAgentEnvVar(name, nextValue) || isSecretReference(scope, nextValue))) {
        const ref = oldRef === scope ? `${scope}:next` : scope;
        env[name] = ref;
        writes.set(ref, nextValue);
      } else {
        if (!secrets && requiresKeychainInPlaintextStore(name, nextValue)) throw new Error(storageRequired);
        env[name] = nextValue;
      }
    }

    const stored: StoredDefaults = {
      version: secrets ? SECRET_REFERENCE_VERSION : PLAINTEXT_VERSION,
      settings: normalizeAgentLaunchDefaults(next),
    };
    const attempted: string[] = [];
    try {
      if (secrets) {
        for (const [ref, value] of writes) {
          attempted.push(ref);
          try {
            await secrets.set(ref, value);
          } catch {
            throw new Error("Unable to save Agent launch environment in credential storage");
          }
        }
      }
      await this.write(stored);
    } catch (error) {
      for (const ref of attempted) this.retired.add(ref);
      await this.cleanup();
      throw error;
    }
    this.stored = stored;
    for (const ref of writes.keys()) this.retired.delete(ref);
    for (const ref of obsolete) this.retired.add(ref);
    await this.cleanup();
    return stored;
  }

  private async cleanup(): Promise<void> {
    if (!this.secrets) return;
    for (const ref of this.retired) {
      try {
        await this.secrets.delete(ref);
        this.retired.delete(ref);
      } catch {
        // The file already names the active slots. Retry unused slots on a later operation.
      }
    }
  }

  private async write({ version, settings }: StoredDefaults): Promise<void> {
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    try {
      const text = JSON.stringify({ version, ...settings }, null, 2) + "\n";
      await fs.writeFile(temporaryPath, text, { encoding: "utf8", mode: 0o600 });
      await fs.rename(temporaryPath, this.filePath);
    } catch (error) {
      await fs.unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }

  private async read(): Promise<StoredDefaults> {
    const empty = { version: PLAINTEXT_VERSION, settings: { agents: {} } } as const;
    let text: string;
    try {
      text = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Recover the defaults below and set the malformed file aside.
    }
    if (!parsed || typeof parsed !== "object" || !("version" in parsed)) {
      await fs.rename(this.filePath, `${this.filePath}.damaged`).catch(() => undefined);
      return empty;
    }
    const { version } = parsed;
    if (version !== 1 && version !== PLAINTEXT_VERSION && version !== SECRET_REFERENCE_VERSION) {
      throw new Error("Unsupported Agent launch settings version");
    }
    const settings = normalizeAgentLaunchDefaults(parsed);
    if (version === SECRET_REFERENCE_VERSION) {
      for (const { id, name, value, env } of environmentEntries(settings)) {
        if (!isSensitiveEnvKey(name) || hasEmbeddedEnvCredentials(value)) continue;
        if (!isSecretReference(secretRef(id, name), value)) delete env[name];
      }
    }
    return { version, settings };
  }
}
