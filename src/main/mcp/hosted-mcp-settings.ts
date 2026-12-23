import { randomBytes, randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import type { KeychainService } from "../hosts/keychain-service";

export type McpKeychain = Pick<KeychainService, "referenceForAgent" | "getSecret" | "setSecret">;
const validToken = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{32}$/u.test(value);
const newToken = (): string => randomBytes(24).toString("base64url");

/** Main-only hosted credential; uses the same runtime-profile Keychain service as Agent keys. */
export class HostedMcpSettings {
  token = "";
  port = 0;
  mayWrite = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly reference: string;

  constructor(private readonly file: string, private readonly keychain: McpKeychain) {
    // This slot is not in agentSecretIds, so the renderer's Agent-key IPC cannot access it.
    this.reference = keychain.referenceForAgent("mcp-hosted");
  }

  async load(): Promise<void> {
    let saved: Record<string, unknown> = {};
    try {
      const value: unknown = JSON.parse(await readFile(this.file, "utf8"));
      if (value && typeof value === "object") saved = value as Record<string, unknown>;
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const stored = await this.keychain.getSecret(this.reference);
    if (stored !== null && !validToken(stored)) throw new Error("Invalid MCP credential in Keychain");
    const token = stored ?? (validToken(saved.hostedToken) ? saved.hostedToken : newToken());
    // Keychain's update is atomic. Never remove the legacy credential until this succeeds.
    if (!stored) await this.keychain.setSecret(this.reference, token);
    const port = typeof saved.port === "number" && Number.isInteger(saved.port) && saved.port > 1024 && saved.port < 65_536 ? saved.port : 0;
    const mayWrite = saved.mayWrite === true;
    await this.persist(port, mayWrite);
    this.token = token;
    this.port = port;
    this.mayWrite = mayWrite;
  }

  async setPort(port: number): Promise<void> {
    await this.serialize(async () => {
      await this.persist(port, this.mayWrite);
      this.port = port;
    });
  }

  async setMayWrite(mayWrite: boolean): Promise<void> {
    await this.serialize(async () => {
      await this.persist(this.port, mayWrite);
      this.mayWrite = mayWrite;
    });
  }

  async regenerate(): Promise<void> {
    await this.serialize(async () => {
      const token = newToken();
      await this.keychain.setSecret(this.reference, token);
      // No await between a successful durable update and invalidating the in-memory old token.
      this.token = token;
    });
  }

  private serialize(work: () => Promise<void>): Promise<void> {
    const next = this.queue.then(work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async persist(port: number, mayWrite: boolean): Promise<void> {
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify({ port, mayWrite }) + "\n", { mode: 0o600 });
      await rename(temporary, this.file);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }
}
