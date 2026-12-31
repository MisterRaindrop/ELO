import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { EncryptedSecretStore, KeychainError, type SecretStoreOptions } from "./secret-store";

export { KeychainError };

export type HostSecretKind = "password" | "private-key-passphrase";

export interface ExecFileResult {
  stdout: string;
  stderr: string;
}

export interface ExecFileRunner {
  run(file: string, args: readonly string[], stdin?: string): Promise<ExecFileResult>;
}

export class CommandExecutionError extends Error {
  constructor(
    message: string,
    readonly exitCode?: number,
  ) {
    super(message);
    this.name = "CommandExecutionError";
  }
}

export class NodeExecFileRunner implements ExecFileRunner {
  constructor(
    private readonly _legacyExpectPath = "/usr/bin/expect",
    private readonly timeoutMs = 10_000,
  ) {
    void this._legacyExpectPath;
  }

  run(file: string, args: readonly string[], stdin?: string): Promise<ExecFileResult> {
    return this.exec(file, args, stdin);
  }

  private exec(
    file: string,
    args: readonly string[],
    stdin?: string,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<ExecFileResult> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        file,
        [...args],
        {
          encoding: "utf8",
          maxBuffer: 1024 * 1024,
          timeout: this.timeoutMs,
          killSignal: "SIGKILL",
          env,
        },
        (error, stdout, stderr) => {
          if (error) {
            // Do not include `error.cmd`: never surface command strings or credentials.
            const exitCode = error.killed ? 124 : typeof error.code === "number" ? error.code : undefined;
            reject(
              new CommandExecutionError(
                "The system credential command failed",
                exitCode,
              ),
            );
            return;
          }
          resolve({ stdout, stderr });
        },
      );
      child.stdin?.on("error", () => undefined);
      if (stdin !== undefined) child.stdin?.end(stdin);
    });
  }
}

const REFERENCE_SCHEME = "keychain://";

/** Credentials addressed by a keychain:// reference on every supported desktop platform. */
export class KeychainService {
  private readonly encryptedStore: EncryptedSecretStore | undefined;
  private readonly changeListeners = new Set<(reference: string) => void>();

  onSecretChanged(listener: (reference: string) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private changed(reference: string) {
    for (const listener of this.changeListeners) {
      try { listener(reference); } catch { /* A subscriber cannot roll back a credential edit. */ }
    }
  }

  constructor(
    private readonly runner: ExecFileRunner = new NodeExecFileRunner(),
    private readonly service = "com.moshihub.credentials",
    private readonly securityPath = "/usr/bin/security",
    options: SecretStoreOptions = {},
  ) {
    const platform = options.platform ?? process.platform;
    if (platform !== "darwin") this.encryptedStore = new EncryptedSecretStore(platform, options);
  }

  referenceForHost(hostId: string, kind: HostSecretKind): string {
    assertReferencePart(hostId, "host id");
    return `${REFERENCE_SCHEME}${encodeURIComponent(this.service)}/${encodeURIComponent(`${hostId}:${kind}`)}`;
  }

  /** Where an Agent backend's API key is kept, e.g. `deepseek`. */
  referenceForAgent(agentId: string): string {
    assertReferencePart(agentId, "agent id");
    return `${REFERENCE_SCHEME}${encodeURIComponent(this.service)}/${encodeURIComponent(`agent:${agentId}:api-key`)}`;
  }

  /** Where a plugin keeps one of its own secrets (`secrets:own`), e.g. its GitHub token. */
  referenceForPlugin(pluginKey: string, key: string): string {
    if (!/^[A-Za-z0-9_.-]{1,200}$/u.test(pluginKey) || !/^[A-Za-z0-9_.-]{1,64}$/u.test(key)) throw new KeychainError("Credential plugin secret is invalid");
    return `${REFERENCE_SCHEME}${encodeURIComponent(this.service)}/${encodeURIComponent(`plugin:${pluginKey}:${key}`)}`;
  }

  /** Where a Bot connector keeps a token, e.g. a GitLab host's (`gitlab`, `https://code.example.com`) or a Slack app's (`slack`, `A0123:bot`). */
  referenceForConnector(kind: "gitlab" | "slack" | "discord" | "linear" | "webhook", id: string): string {
    assertReferencePart(id, "connector id");
    if (id.length > 500) throw new KeychainError("Credential connector id is invalid");
    return `${REFERENCE_SCHEME}${encodeURIComponent(this.service)}/${encodeURIComponent(`connector:${kind}:${id}`)}`;
  }

  referenceForCustomMcp(id: string, kind: "env" | "header", key: string): string {
    assertReferencePart(id, "custom MCP id");
    assertReferencePart(key, "custom MCP key");
    const account = `custom-mcp:${id}:${kind}:${key}`;
    return `${REFERENCE_SCHEME}${encodeURIComponent(this.service)}/${encodeURIComponent(account)}`;
  }

  referenceForMobile(key: string): string {
    assertReferencePart(key, "mobile credential id");
    return `${REFERENCE_SCHEME}${encodeURIComponent(this.service)}/${encodeURIComponent(`mobile:${key}`)}`;
  }

  /** Where the auto-updater keeps a secret, e.g. a private GitHub Releases token. */
  referenceForUpdater(key: string): string {
    if (!/^[A-Za-z0-9_.-]{1,64}$/u.test(key)) throw new KeychainError("Credential updater secret is invalid");
    return `${REFERENCE_SCHEME}${encodeURIComponent(this.service)}/${encodeURIComponent(`updater:${key}`)}`;
  }

  /** Where `request_secret` keeps an optional reusable secret, isolated from `agent:*` credentials. */
  referenceForSecretRequest(name: string): string {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 128 || /[\0\r\n]/u.test(trimmed)) {
      throw new KeychainError("Credential secret request name is invalid");
    }
    const lowered = trimmed.toLowerCase();
    const slug = lowered
      .replace(/[^a-z0-9_.-]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .slice(0, 96);
    const key = slug && slug === lowered
      ? slug
      : `${slug || "secret"}-${createHash("sha256").update(trimmed).digest("hex").slice(0, 12)}`;
    return `${REFERENCE_SCHEME}${encodeURIComponent(this.service)}/${encodeURIComponent(`request-secret:${key}`)}`;
  }

  async setHostSecret(
    hostId: string,
    kind: HostSecretKind,
    secret: string,
  ): Promise<string> {
    const reference = this.referenceForHost(hostId, kind);
    await this.setSecret(reference, secret);
    return reference;
  }

  async setSecret(reference: string, secret: string): Promise<void> {
    await this.save(reference, secret);
    this.changed(reference);
  }

  private async save(reference: string, secret: string): Promise<void> {
    if (secret.length === 0 || secret.includes("\0")) {
      throw new KeychainError("Credential must be a non-empty string");
    }
    const { service, account } = parseReference(reference);
    if (this.encryptedStore) return this.encryptedStore.set(service, account, secret);
    try {
      // Use `security -i` (commands over stdin) with `-X <hex>` so the secret never
      // appears in argv or process environment AND bypasses macOS `getpass()`'s
      // 128-byte truncation limit (which silently corrupted 164-byte OpenAI `sk-proj-` keys).
      const hex = Buffer.from(secret, "utf8").toString("hex");
      const command = `add-generic-password -U -a ${quoteSecurityArg(account)} -s ${quoteSecurityArg(service)} -X ${hex}\n`;
      // macOS `security -i` reads lines into a fixed 4,096-byte buffer; reject oversized commands before spawning so input is never split.
      if (Buffer.byteLength(command, "utf8") >= 4096) {
        throw new KeychainError("Credential is too large for macOS Keychain CLI");
      }
      await this.runner.run(this.securityPath, ["-i"], command);
    } catch (error) {
      if (error instanceof KeychainError) throw error;
      if (error instanceof CommandExecutionError && error.exitCode === 124) {
        throw new KeychainError("macOS Keychain credential prompt timed out");
      }
      throw new KeychainError("Unable to save the credential in macOS Keychain");
    }
  }

  async getSecret(reference: string): Promise<string | null> {
    const { service, account } = parseReference(reference);
    if (this.encryptedStore) return this.encryptedStore.get(service, account);
    try {
      const { stdout } = await this.runner.run(this.securityPath, [
        "find-generic-password",
        "-a",
        account,
        "-s",
        service,
        "-w",
      ]);
      return stdout.replace(/[\r\n]+$/, "");
    } catch (error) {
      // `security` uses 44 when an item cannot be found.
      if (error instanceof CommandExecutionError && error.exitCode === 44) return null;
      throw new KeychainError("Unable to read the credential from macOS Keychain");
    }
  }

  async deleteSecret(reference: string): Promise<boolean> {
    const removed = await this.remove(reference);
    this.changed(reference);
    return removed;
  }

  private async remove(reference: string): Promise<boolean> {
    const { service, account } = parseReference(reference);
    if (this.encryptedStore) return this.encryptedStore.delete(service, account);
    try {
      await this.runner.run(this.securityPath, [
        "delete-generic-password",
        "-a",
        account,
        "-s",
        service,
      ]);
      return true;
    } catch (error) {
      if (error instanceof CommandExecutionError && error.exitCode === 44) return false;
      throw new KeychainError("Unable to delete the credential from macOS Keychain");
    }
  }
}

function parseReference(reference: string): { service: string; account: string } {
  if (!reference.startsWith(REFERENCE_SCHEME)) {
    throw new KeychainError("Credential reference is invalid");
  }

  const separator = reference.indexOf("/", REFERENCE_SCHEME.length);
  if (separator === -1) throw new KeychainError("Credential reference is invalid");

  try {
    const service = decodeURIComponent(
      reference.slice(REFERENCE_SCHEME.length, separator),
    );
    const account = decodeURIComponent(reference.slice(separator + 1));
    if (!service || !account || /[\0\r\n]/u.test(service) || /[\0\r\n]/u.test(account)) {
      throw new Error("Empty or multiline reference component");
    }
    return { service, account };
  } catch {
    throw new KeychainError("Credential reference is invalid");
  }
}

function quoteSecurityArg(value: string): string {
  return `"${value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;
}

function assertReferencePart(value: string, label: string): void {
  if (!value || /[\0\r\n]/u.test(value)) {
    throw new KeychainError(`Credential ${label} is invalid`);
  }
}
