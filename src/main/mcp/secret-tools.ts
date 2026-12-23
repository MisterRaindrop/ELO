import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { redactSecrets } from "../../shared/secret-policy";
import type { SecretRequestCreateInput, SecretRequestResult } from "../secrets/SecretRequestService";

export const MOSHI_SECRET_TOOLS = ["request_secret"] as const;
export type MoshiSecretTool = (typeof MOSHI_SECRET_TOOLS)[number];

export interface McpSecretTools {
  request(input: SecretRequestCreateInput, signal?: AbortSignal): Promise<SecretRequestResult>;
}

export interface SecretToolCaller {
  label: string;
  isAuthorized?: () => boolean;
}

export const requestSecretInputSchema = {
  name: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .describe("Stable identifier for the secret (e.g. OPENAI_API_KEY or prod-db-password)."),
  label: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe("Human-readable label shown to the user on the private input card."),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe("Brief explanation of why this secret is needed right now."),
  envVar: z
    .string()
    .trim()
    .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u)
    .optional()
    .describe("Optional environment variable name suggested for reading the secret file."),
  ttlSeconds: z
    .number()
    .int()
    .min(15)
    .max(3_600)
    .optional()
    .describe("Seconds before the ephemeral 0600 secret file is securely wiped (default 300)."),
};

type RequestSecretArgs = z.infer<z.ZodObject<typeof requestSecretInputSchema>>;

export function registerSecretTools(
  server: McpServer,
  caller: SecretToolCaller,
  secrets: McpSecretTools,
  onCall?: (tool: MoshiSecretTool, args: Record<string, unknown>) => void,
  parentSignal?: AbortSignal,
): void {
  server.registerTool(
    "request_secret",
    {
      description:
        "Prompt the user via a private out-of-band input card to supply a secret (API key, token, or password). " +
        "The secret value is NEVER returned in tool output or chat history; upon approval, it is written to a temporary " +
        "0600 file that is automatically wiped after TTL expiry, and only the file path and metadata are returned.",
      inputSchema: requestSecretInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (async (args: RequestSecretArgs, extra: RequestHandlerExtra<ServerRequest, ServerNotification>) => {
      if (caller.isAuthorized?.() === false) {
        return { isError: true, content: [{ type: "text" as const, text: "Permission revoked or unauthorized." }] };
      }

      const signal =
        parentSignal && extra?.signal ? AbortSignal.any([parentSignal, extra.signal]) : (parentSignal ?? extra?.signal);

      // Log only metadata — never any secret value.
      onCall?.("request_secret", {
        name: args.name,
        ...(args.label ? { label: args.label } : {}),
        ...(args.envVar ? { envVar: args.envVar } : {}),
        ...(args.ttlSeconds !== undefined ? { ttlSeconds: args.ttlSeconds } : {}),
      });

      try {
        const result = await secrets.request(
          {
            callerLabel: caller.label,
            name: args.name,
            ...(args.label ? { label: args.label } : {}),
            ...(args.reason ? { reason: args.reason } : {}),
            ...(args.envVar ? { envVar: args.envVar } : {}),
            ...(args.ttlSeconds !== undefined ? { ttlSeconds: args.ttlSeconds } : {}),
          },
          signal,
        );

        if (result.status === "granted") {
          // Strict whitelist of returned fields: zero secret value leakage.
          const safePayload = {
            status: "granted" as const,
            delivery: result.delivery,
            path: result.path,
            ...(result.envVar ? { envVar: result.envVar } : {}),
            expiresAt: result.expiresAt,
            handle: result.handle,
          };
          return { content: [{ type: "text" as const, text: JSON.stringify(safePayload) }] };
        }

        const rejectedPayload = {
          status: result.status,
          ...(result.reason ? { reason: redactSecrets(result.reason) } : {}),
        };
        return {
          isError: true,
          content: [{ type: "text" as const, text: JSON.stringify(rejectedPayload) }],
        };
      } catch (error) {
        const reason = redactSecrets(error instanceof Error ? error.message : String(error));
        return {
          isError: true,
          content: [{ type: "text" as const, text: JSON.stringify({ status: "error", reason }) }],
        };
      }
    }) as never,
  );
}
