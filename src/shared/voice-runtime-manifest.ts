import { z } from "zod";

export const VOICE_RUNTIME_PROTOCOL = 1;

export const voiceRuntimeSha256Schema = z.string().regex(/^[0-9a-f]{64}$/iu)
  .transform((hash) => hash.toLowerCase());
const version = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,95}$/u;
export const voiceRuntimeVersionIdSchema = z.string().regex(/^[0-9a-z][0-9a-z._+-]{0,95}-[0-9a-f]{8}$/u);
const httpsUrl = z.url({ protocol: /^https$/u }).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password && !url.hash;
});

/** Artifact pins are supplied by the signed App, never by a download or an imported package. */
export const voiceRuntimeManifestSchema = z.strictObject({
  version: z.string().regex(version).transform((value) => value.toLowerCase()),
  runtimeProtocol: z.number().int().positive(),
  platform: z.literal("darwin"),
  arch: z.literal("arm64"),
  minMacOsVersion: z.string().regex(/^\d{1,3}(?:\.\d{1,3}){1,2}$/u),
  artifactFormat: z.enum(["dmg", "tar.gz"]),
  sha256: voiceRuntimeSha256Schema,
  sizeBytes: z.number().int().positive(),
  uvLockSha256: voiceRuntimeSha256Schema,
  downloadUrls: z.strictObject({
    primary: httpsUrl,
    mirrors: z.array(httpsUrl).min(1),
  }).refine(({ primary, mirrors }) => mirrors.some((mirror) => new URL(mirror).href !== new URL(primary).href),
    "The runtime requires a mirror distinct from the primary URL"),
});

export type VoiceRuntimeManifest = z.infer<typeof voiceRuntimeManifestSchema>;

interface VoiceRuntimeStatusDetails {
  runtimeProtocol: typeof VOICE_RUNTIME_PROTOCOL;
  supportsRollback: boolean;
  activeVersion?: string;
  /** null denotes a pending switch to the bundled resources. */
  pendingVersion?: string | null;
}

/** Desktop and iOS can distinguish protocol support, runtime availability and host support. */
export type VoiceRuntimeInstallStatus = VoiceRuntimeStatusDetails & (
  | { state: "ready"; protocolSupported: true; source: "custom" | "extension" | "bundled" }
  | { state: "not-installed" | "installing" | "unsupported-platform"; protocolSupported: true }
  | { state: "protocol-mismatch"; protocolSupported: false; installedProtocol: number }
  | { state: "error"; protocolSupported: true; message: string }
);
