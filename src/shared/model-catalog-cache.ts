import { z } from "zod";
import { terminalAgentIds } from "./agent-catalog";
import { brainProviders, reasoningEfforts } from "./bot-contracts";
import { NEW_SESSION_EFFORTS } from "./contracts";
import { holdsSecret } from "./secret-policy";

// Display names can also come from third-party CLIs, user input and API catalogs.
export const catalogText = z.string().max(512).refine((value) =>
  !/[\p{Cc}]|:\/\/|(?:^|\s)--\w|\b[A-Za-z_]\w*=|\bBearer\s+\S|\bsk-(?:proj-|svcacct-)/iu.test(value)
  && !holdsSecret(value));

export const modelVariantsSchema = z.partialRecord(z.enum(NEW_SESSION_EFFORTS), catalogText.min(1));
export const modelOptionSchema = z.strictObject({
  provider: z.enum(brainProviders),
  id: catalogText,
  label: catalogText.min(1),
  labelEn: catalogText.optional(),
  catalogSource: z.enum(["fallback", "cli", "api"]).optional(),
  providerLabel: catalogText.optional(),
  providerLabelEn: catalogText.optional(),
  accountId: catalogText.optional(),
  accountLabel: catalogText.optional(),
  isDefault: z.boolean().optional(),
  supportedEfforts: z.array(z.enum(reasoningEfforts)),
  variants: modelVariantsSchema.optional(),
  unavailableReason: catalogText.optional(),
});
export const modelOptionsSchema = z.array(modelOptionSchema);

export const agentDetectionSchema = z.strictObject({
  hostId: catalogText.min(1).max(200),
  installed: z.array(z.enum(terminalAgentIds)),
  checkedAt: z.union([z.literal(""), z.iso.datetime({ offset: true })]),
});
