import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { z } from "zod";
import { isTerminalAgentId } from "../../shared/agent-catalog";
import { CUSTOM_AGENT_ID_PATTERN } from "../../shared/contracts";

const FILE_VERSION = 1;
const envKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u, "must be an environment variable name");
const absolutePath = (value: string): boolean => {
  const isAbsolute = posix.isAbsolute(value) || /^[A-Za-z]:[\\/]/u.test(value);
  return isAbsolute && !/[\u0000-\u001f\u007f]/u.test(value) && !value.split(/[\\/]/u).includes("..");
};

const workingDirectory = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.enum(["workspace", "home"]) }),
  z.strictObject({ kind: z.literal("absolute"), path: z.string().max(4096).refine(absolutePath, "must be an absolute path without parent segments") }),
]);

const commonFields = {
  id: z.string().regex(CUSTOM_AGENT_ID_PATTERN).refine((id) => !isTerminalAgentId(id), "ID is reserved for a built-in agent"),
  displayName: z.string().trim().min(1).max(80).regex(/^[^\u0000-\u001f\u007f]+$/u),
};

const agentSchema = z.discriminatedUnion("protocol", [
  z.strictObject({
    ...commonFields,
    protocol: z.enum(["cli", "acp"]),
    command: z.string().max(4096).refine((value) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/u.test(value) || absolutePath(value),
      "must be an executable name or an absolute path"),
    args: z.array(z.string().max(8192).refine((value) => !value.includes("\0"), "argument cannot contain NUL")).max(128).default([]),
    envKeys: z.array(envKey).max(64).refine((keys) => new Set(keys).size === keys.length, "duplicate environment variable name").optional(),
    workingDirectory: workingDirectory.optional(),
  }),
  z.strictObject({
    ...commonFields,
    protocol: z.literal("openai-compatible"),
    baseUrl: z.string().max(4096).refine((value) => {
      const url = URL.parse(value);
      return /^https?:\/\/[^/]/iu.test(value) && !/[\s\\?#]/u.test(value)
        && !!url?.hostname && !url.username && !url.password
        && !/^https?:\/\/[^/]*@/iu.test(value);
    }, "must be an HTTP(S) base URL without credentials, a query, or a fragment"),
    model: z.string().trim().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/u),
    apiKeyEnv: envKey.optional(),
  }),
]);

const registrySchema = z.strictObject({
  version: z.literal(FILE_VERSION),
  agents: z.array(agentSchema).refine((agents) => new Set(agents.map((agent) => agent.id)).size === agents.length, "duplicate agent ID"),
});

export type CustomAgent = z.output<typeof agentSchema>;
export type CustomAgentInput = z.input<typeof agentSchema>;
export type CustomAgentValidation = { ok: true; agent: CustomAgent } | { ok: false; error: string };

function validationMessage(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "agent"}: ${issue.message}`).join("; ");
}

export function validateCustomAgent(value: unknown): CustomAgentValidation {
  const parsed = agentSchema.safeParse(value);
  return parsed.success ? { ok: true, agent: parsed.data } : { ok: false, error: validationMessage(parsed.error) };
}

/** A declarative catalog. The launch service resolves working directories and environment names. */
export class CustomAgentRegistry {
  readonly filePath: string;
  private writing: Promise<unknown> = Promise.resolve();

  constructor(options: { dataDirectory: string }) {
    this.filePath = join(options.dataDirectory, "custom-agents.json");
  }

  validate(value: unknown): CustomAgentValidation {
    return validateCustomAgent(value);
  }

  async list(): Promise<CustomAgent[]> {
    await this.writing;
    return this.read();
  }

  async get(id: string): Promise<CustomAgent | undefined> {
    return (await this.list()).find((agent) => agent.id === id);
  }

  async upsert(value: unknown): Promise<CustomAgent> {
    const validated = this.validate(value);
    if (!validated.ok) throw new Error(validated.error);
    const { agent } = validated;
    return this.enqueue(async () => {
      const agents = await this.read();
      const index = agents.findIndex((entry) => entry.id === agent.id);
      if (index === -1) agents.push(agent);
      else agents[index] = agent;
      await this.write(agents);
      return agent;
    });
  }

  remove(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      const agents = await this.read();
      const remaining = agents.filter((agent) => agent.id !== id);
      if (remaining.length === agents.length) return false;
      await this.write(remaining);
      return true;
    });
  }

  private enqueue<T>(mutate: () => Promise<T>): Promise<T> {
    const operation = this.writing.then(mutate);
    this.writing = operation.catch(() => undefined);
    return operation;
  }

  private async read(): Promise<CustomAgent[]> {
    let text: string;
    try {
      text = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const parsed = registrySchema.safeParse(JSON.parse(text));
    if (!parsed.success) throw new Error(`Invalid custom-agents.json: ${validationMessage(parsed.error)}`);
    return parsed.data.agents;
  }

  private async write(agents: CustomAgent[]): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify({ version: FILE_VERSION, agents }, null, 2) + "\n", {
        encoding: "utf8", mode: 0o600, flag: "wx",
      });
      await rename(temporary, this.filePath);
    } catch (error) {
      // A failed exclusive open owns no temporary file.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }
}
