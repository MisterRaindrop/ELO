import { z } from "zod";
import type { SkillAssetSource, SkillUpstreamInfo } from "../../shared/settings/agent-hub-channels";

export const skillOriginClient = z.enum([
  "claude", "codex", "agy", "agents", "claude-plugin", "codex-plugin", "agy-plugin", "manual",
]);
export const skillDigest = z.string().regex(/^[a-f0-9]{64}$/u);
export const skillHostId = z.string().trim().min(1).max(200).regex(/^[^\x00-\x1f\x7f]+$/u);
export const skillOriginPath = z.string().max(4096).regex(/^\/[^\x00-\x1f\\]+$/u)
  .refine(path => path.slice(1).split("/").every(part => part && part !== "." && part !== ".."));
export const upstreamSchema = z.object({
  originHostId: skillHostId, originHostName: z.string(), originClient: skillOriginClient, originPath: skillOriginPath,
  marketplace: z.string().optional(), pluginId: z.string().optional(), version: z.string().optional(),
  gitCommitSha: z.string().optional(), lockSource: z.string().optional(),
  upstreamUpdateAvailable: z.boolean().optional(), latestUpstreamVersion: z.string().optional(),
  latestUpstreamDigest: skillDigest.optional(),
}) satisfies z.ZodType<SkillUpstreamInfo>;

const aliasSchema = z.discriminatedUnion("mode", [
  z.object({ path: z.string(), mode: z.literal("symlink"), linkTarget: z.string() }),
  z.object({ path: z.string(), mode: z.literal("copy") }),
]);
const recordedUpstream: z.ZodType<SkillUpstreamInfo> = upstreamSchema.passthrough();
const ownership = z.enum(["created", "preexisting", "adopted_with_consent"]);
const receiptEntrySchema = z.object({
  ownership: ownership.optional(),
  source: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("builtin"), pluginKey: z.string() }),
    z.object({ kind: z.literal("kb-entry"), entryId: z.string() }),
    z.object({ kind: z.literal("managed"), upstream: recordedUpstream }),
  ]),
  contentDigest: skillDigest,
  installedAt: z.string(),
  placements: z.object({
    canonical: z.object({ path: z.string(), mode: z.literal("canonical") }),
    claude: aliasSchema,
    agy: aliasSchema.optional(),
  }),
});
export const receiptSchema = z.object({
  schemaVersion: z.literal(1),
  profiles: z.record(z.string(), z.record(z.string(), receiptEntrySchema)),
});
// Profile and slug are the enclosing keys. Project legacy entries on read so rewriting
// any profile also removes local provenance from other profiles' remote entries.
const remoteEntry = z.object({
  sourceKind: z.enum(["builtin", "kb-entry", "managed"]),
  contentDigest: skillDigest, installedAt: z.string(), ownership: ownership.optional(),
});
const remoteEntryOrLegacy = z.union([remoteEntry.strict(), receiptEntrySchema.transform(entry => ({
  sourceKind: entry.source.kind, contentDigest: entry.contentDigest, installedAt: entry.installedAt, ownership: entry.ownership,
}))]);
export const remoteReceiptSchema = z.object({
  schemaVersion: z.literal(1),
  profiles: z.record(z.string(), z.record(z.string(), remoteEntryOrLegacy)),
});
export type RemoteReceiptEntry = z.infer<typeof remoteEntry>;
export type RemoteReceipt = z.infer<typeof remoteReceiptSchema>;

export function preservedOwnership(kind: SkillAssetSource["kind"], value?: z.infer<typeof ownership>) {
  // Older managed receipts may have been acquired solely by matching a digest.
  return value === "preexisting" || (!value && kind === "managed");
}
export type ReceiptEntry = z.infer<typeof receiptEntrySchema>;
export type Receipt = z.infer<typeof receiptSchema>;

export function sameSource(a: SkillAssetSource, b: SkillAssetSource): boolean {
  if (a.kind === "builtin") return b.kind === "builtin" && a.pluginKey === b.pluginKey;
  if (a.kind === "kb-entry") return b.kind === "kb-entry" && a.entryId === b.entryId;
  // The profile + slug identifies a central record. Its upstream can move or be upgraded.
  return b.kind === "managed";
}
