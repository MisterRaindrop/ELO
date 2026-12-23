import { z } from "zod";
import { lineHoldsSecretByPolicy } from "./bot-text-scan";

export const PROJECT_CONTRACT_FILENAME = "elo.yaml";
export const DEFAULT_VERIFICATION_TIMEOUT_SECONDS = 600;

const envReference = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/gu;
const authReference = /(?:\b(?:Bearer|Basic) +)?(?:"\$\{[A-Za-z_][A-Za-z0-9_]*\}"|'\$\{[A-Za-z_][A-Za-z0-9_]*\}'|\$\{[A-Za-z_][A-Za-z0-9_]*\})/giu;
const secretMessage = 'Use an environment reference such as ${ENV_VAR} for credentials.';
const nonempty = z.string()
  .refine((value) => value.trim().length > 0, "Expected nonempty text.")
  .refine((value) => !/[\u0000\r\n]/u.test(value), "Expected a single line of text.");
const text = nonempty.refine((value) => {
  const literal = value.replace(authReference, "");
  return !literal.includes("-----BEGIN ") && !lineHoldsSecretByPolicy(literal);
}, secretMessage);
const agentId = z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/iu, "Expected an agent ID.");
const relativePath = text.refine(
  (value) => !/^(?:[\\/~]|[a-z]:)/iu.test(value) && !value.split(/[\\/]/u).includes(".."),
  "Use a repository-relative path without parent traversal.",
);

const workspace = z.strictObject({
  setupCommands: z.array(text).optional(),
  worktreeCopyFiles: z.array(relativePath).optional(),
  defaultBranch: text.optional(),
});

const agents = z.strictObject({
  default: agentId.optional(),
  allowed: z.array(agentId).optional(),
  custom: z.array(agentId).optional(),
}).superRefine(({ default: preferred, allowed }, ctx) => {
  if (preferred && allowed && !allowed.includes(preferred)) {
    ctx.addIssue({ code: "custom", path: ["default"], message: "Include the default agent in agents.allowed." });
  }
});

const verify = z.strictObject({
  commands: z.array(text).optional(),
  timeoutSeconds: z.number().int().min(1).max(86_400).optional(),
});

/** Detect absolute root grants even when validation runs on a different OS. */
export function isSandboxFilesystemRoot(path: string): boolean {
  const unc = /^[\\/]{2}(?:[?.][\\/]UNC[\\/])?[^\\/]+[\\/]+[^\\/]+/iu.exec(path);
  const drive = /^[A-Za-z]:[\\/]+/u.exec(path);
  const windows = Boolean(unc?.[0].includes("\\") || drive || path.startsWith("\\"));
  const prefix = (windows ? (drive ?? unc) : null)?.[0]
    ?? (windows ? /^[\\/]+/u : /^\/+/u).exec(path)?.[0];
  if (!prefix) return false;
  const segments = path.slice(prefix.length).split(windows ? /[\\/]+/u : /\/+/u);
  let depth = 0;
  for (const segment of segments) {
    if (segment === "..") depth = Math.max(0, depth - 1);
    else if (segment && segment !== ".") depth += 1;
  }
  return depth === 0;
}

const sandboxGrant = text.refine((value) => !isSandboxFilesystemRoot(value), "Sandbox grants cannot use the filesystem root.");

const sandbox = z.strictObject({
  mode: z.enum(["off", "read-only", "workspace-write"]).optional(),
  network: z.enum(["none", "loopback", "full"]).optional(),
  additionalReadPaths: z.array(sandboxGrant).optional(),
  additionalWritePaths: z.array(sandboxGrant).optional(),
});

const recipeId = z.string().regex(/^[a-zA-Z0-9._-]{1,48}$/u, "Expected an environment recipe ID.");
const commandLine = text.refine((value) => !/\p{Cc}/u.test(value), "Commands cannot contain control characters.");
const lifecycleCommand = z.union([commandLine, z.strictObject({
  command: commandLine,
  timeoutSeconds: z.number().int().min(1).max(86_400).optional(),
  envAllowlist: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u)).optional(),
})]);

export const environmentRecipeSchema = z.strictObject({
  id: recipeId.optional(),
  label: text,
  provider: z.enum(["docker", "devcontainer", "modal", "fly", "ssh", "custom"]),
  connection: z.enum(["ssh", "elo-serve", "docker-exec"]),
  lifecycle: z.strictObject({
    create: lifecycleCommand,
    suspend: lifecycleCommand.optional(),
    resume: lifecycleCommand.optional(),
    destroy: lifecycleCommand,
    doctor: lifecycleCommand.optional(),
  }),
  autoSuspendIdleMinutes: z.number().int().min(1).max(1440).optional(),
  default: z.boolean().optional(),
});

const environments = z.record(recipeId, environmentRecipeSchema).superRefine((recipes, ctx) => {
  let hasDefault = false;
  for (const [id, recipe] of Object.entries(recipes)) {
    if (recipe.id !== undefined && recipe.id !== id) {
      ctx.addIssue({ code: "custom", path: [id, "id"], message: "Match the environment recipe's mapping key." });
    }
    if (recipe.default) {
      if (hasDefault) ctx.addIssue({ code: "custom", path: [id, "default"], message: "Choose one default environment recipe." });
      hasDefault = true;
    }
  }
});

const hibernation = z.strictObject({
  enabled: z.boolean().optional(),
  idleMinutes: z.number().int().min(0).max(0xffff_ffff)
    .transform((minutes) => Math.max(1, Math.min(1440, minutes))).optional(),
});

const referenceOnly = z.string().regex(/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/u, secretMessage);
const headerValue = z.string().regex(/^(?:(?:Bearer|Basic) )?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/iu, secretMessage);
const sensitiveOption = /^(?:--?)?[a-z0-9_.-]*(?:token|password|passwd|passphrase|secret|api[-_]?key|private[-_]?key|authorization|credential|cookie)$/iu;

const stdioServer = z.strictObject({
  transport: z.literal("stdio"),
  command: text,
  args: z.array(text).optional(),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u), referenceOnly).optional(),
}).superRefine(({ args = [] }, ctx) => {
  for (const [index, arg] of args.entries()) {
    const assignment = arg.indexOf("=");
    const option = assignment === -1 ? arg : arg.slice(0, assignment);
    if (!sensitiveOption.test(option) || (assignment === -1 && !option.startsWith("-"))) continue;
    const value = assignment === -1 ? args[index + 1] : arg.slice(assignment + 1);
    if (!referenceOnly.safeParse(value).success) {
      ctx.addIssue({ code: "custom", path: ["args", assignment === -1 && value !== undefined ? index + 1 : index], message: secretMessage });
    }
  }
});

const httpServer = z.strictObject({
  transport: z.literal("http"),
  url: text.refine((value) => {
    try {
      const resolved = new URL(value.replace(envReference, "env-reference"));
      return /^https?:\/\//iu.test(value) && !/[?#\s\\]/u.test(value) && !resolved.username && !resolved.password;
    } catch {
      return false;
    }
  }, "Use an HTTP(S) URL without credentials, a query string or a fragment. Supply credentials in headers via environment references."),
  headers: z.record(z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u), headerValue).optional(),
});

export const projectContractSchema = z.strictObject({
  version: z.literal(1),
  name: text,
  description: text.optional(),
  workspace: workspace.optional(),
  agents: agents.optional(),
  verify: verify.optional(),
  sandbox: sandbox.optional(),
  environments: environments.optional(),
  hibernation: hibernation.optional(),
  mcp: z.strictObject({
    servers: z.record(
      z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/iu, "Expected an MCP server ID."),
      z.discriminatedUnion("transport", [stdioServer, httpServer]),
    ),
  }).optional(),
});

export type ProjectContract = z.infer<typeof projectContractSchema>;
export type EnvironmentRecipe = z.infer<typeof environmentRecipeSchema>;
