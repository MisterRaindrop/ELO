/**
 * Canonical parser/formatter for Uplink Space pairing URIs (RFC 0002 v1.4 §3.3).
 *
 * Accepts both:
 *   elo-uplink://v1?url=<https-url>&space=<space_id>&key=<space_key>[&fp=<64hex>][&name=<label>]
 * and legacy Phase 1 links:
 *   elo-uplink://?url=<https-url>&space=<space_id>&key=<space_key>[&fp=<64hex>]
 */

export interface ParsedUplinkPairingUri {
  relayUrl: string;
  spaceId: string;
  spaceKey?: string;
  fingerprint?: string;
  name?: string;
}

export interface ParseUplinkPairingUriOptions {
  /** Only enabled in local automated tests for loopback HTTP fixtures. */
  allowLoopbackHttp?: boolean;
}

const SPACE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const FINGERPRINT_RE = /^[a-f0-9]{64}$/;
const SPACE_KEY_RE = /^[\x21-\x7e]{8,512}$/;

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1" || normalized === "[::1]";
}

export function normalizeRelayBaseUrl(rawUrl: string, options?: ParseUplinkPairingUriOptions): string | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  const allowHttp = Boolean(options?.allowLoopbackHttp) && parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
  if (parsed.protocol !== "https:" && !allowHttp) return undefined;
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
  if (parsed.pathname && parsed.pathname !== "/") return undefined;
  return parsed.origin;
}

export function parseUplinkPairingUri(
  raw: string,
  options?: ParseUplinkPairingUriOptions,
): ParsedUplinkPairingUri | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("elo-uplink://")) return undefined;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }

  // Only allow empty host (legacy `elo-uplink://?...`) or `v1` (`elo-uplink://v1?...`).
  const host = parsed.hostname.toLowerCase();
  if (host !== "" && host !== "v1") return undefined;
  if (parsed.pathname && parsed.pathname !== "/") return undefined;
  if (parsed.username || parsed.password || parsed.hash) return undefined;

  const rawUrl = parsed.searchParams.get("url")?.trim();
  const spaceId = parsed.searchParams.get("space")?.trim();
  if (!rawUrl || !spaceId || !SPACE_ID_RE.test(spaceId)) return undefined;

  const relayUrl = normalizeRelayBaseUrl(rawUrl, options);
  if (!relayUrl) return undefined;

  const spaceKey = parsed.searchParams.get("key")?.trim();
  if (parsed.searchParams.has("key") && (!spaceKey || !SPACE_KEY_RE.test(spaceKey))) {
    return undefined;
  }

  const rawFp = parsed.searchParams.get("fp")?.trim().toLowerCase();
  if (parsed.searchParams.has("fp") && (!rawFp || !FINGERPRINT_RE.test(rawFp))) {
    return undefined;
  }

  const name = parsed.searchParams.get("name")?.trim();
  if (name && name.length > 128) return undefined;

  return {
    relayUrl,
    spaceId,
    ...(spaceKey ? { spaceKey } : {}),
    ...(rawFp ? { fingerprint: rawFp } : {}),
    ...(name ? { name } : {}),
  };
}

export function formatUplinkPairingUri(
  input: ParsedUplinkPairingUri,
  options?: ParseUplinkPairingUriOptions,
): string {
  const relayUrl = normalizeRelayBaseUrl(input.relayUrl, options);
  if (!relayUrl) throw new Error("Invalid relayUrl for pairing URI");
  if (!SPACE_ID_RE.test(input.spaceId)) throw new Error("Invalid spaceId for pairing URI");

  const params = new URLSearchParams();
  params.set("url", relayUrl);
  params.set("space", input.spaceId);
  if (input.spaceKey) {
    if (!SPACE_KEY_RE.test(input.spaceKey)) throw new Error("Invalid spaceKey for pairing URI");
    params.set("key", input.spaceKey);
  }
  if (input.fingerprint) {
    const fp = input.fingerprint.trim().toLowerCase();
    if (!FINGERPRINT_RE.test(fp)) throw new Error("Invalid fingerprint for pairing URI");
    params.set("fp", fp);
  }
  if (input.name?.trim()) {
    const name = input.name.trim();
    if (name.length > 128) throw new Error("Invalid name for pairing URI");
    params.set("name", name);
  }
  return `elo-uplink://v1?${params.toString()}`;
}

/**
 * Phase 1.5B OOB Device Pairing URI (`elo-uplink://pair/v1?...`).
 * Shared between Mac paste-link flow and iPhone in-app QR scan flow (RFC 0002 §4.3 / RFC 0003 §3.4).
 */
export interface ParsedOobDevicePairingUri {
  relayUrl: string;
  spaceId: string;
  enrollToken: string;
  pairingSecret: string;
  ownerPub: string;
  rootEpoch: number;
  deviceType: "macos" | "ios";
  fingerprint?: string;
  name?: string;
}

const TOKEN_64HEX_RE = /^[a-f0-9]{64}$/;
const B64URL_RE = /^[A-Za-z0-9_-]{16,128}$/;

export function parseOobDevicePairingUri(
  raw: string,
  options?: ParseUplinkPairingUriOptions,
): ParsedOobDevicePairingUri | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("elo-uplink://pair/v1")) return undefined;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }

  if (parsed.hostname.toLowerCase() !== "pair" || parsed.pathname !== "/v1") return undefined;
  if (parsed.username || parsed.password || parsed.hash) return undefined;

  const rawUrl = parsed.searchParams.get("url")?.trim();
  const spaceId = parsed.searchParams.get("space")?.trim();
  const enrollToken = parsed.searchParams.get("token")?.trim().toLowerCase();
  const pairingSecret = parsed.searchParams.get("secret")?.trim();
  const ownerPub = parsed.searchParams.get("owner")?.trim();
  const rawEpoch = parsed.searchParams.get("epoch")?.trim();
  const rawType = parsed.searchParams.get("type")?.trim().toLowerCase();

  if (!rawUrl || !spaceId || !SPACE_ID_RE.test(spaceId)) return undefined;
  const relayUrl = normalizeRelayBaseUrl(rawUrl, options);
  if (!relayUrl) return undefined;
  if (!enrollToken || !TOKEN_64HEX_RE.test(enrollToken)) return undefined;
  if (!pairingSecret || !B64URL_RE.test(pairingSecret)) return undefined;
  if (!ownerPub || !B64URL_RE.test(ownerPub)) return undefined;
  if (!rawEpoch || !/^[1-9][0-9]*$/.test(rawEpoch)) return undefined;
  const rootEpoch = Number(rawEpoch);
  if (!Number.isSafeInteger(rootEpoch) || rootEpoch < 1) return undefined;
  if (rawType !== "macos" && rawType !== "ios") return undefined;

  const rawFp = parsed.searchParams.get("fp")?.trim().toLowerCase();
  if (parsed.searchParams.has("fp") && (!rawFp || !FINGERPRINT_RE.test(rawFp))) return undefined;

  const name = parsed.searchParams.get("name")?.trim();
  if (name && name.length > 128) return undefined;

  return {
    relayUrl,
    spaceId,
    enrollToken,
    pairingSecret,
    ownerPub,
    rootEpoch,
    deviceType: rawType,
    ...(rawFp ? { fingerprint: rawFp } : {}),
    ...(name ? { name } : {}),
  };
}

export function formatOobDevicePairingUri(
  input: ParsedOobDevicePairingUri,
  options?: ParseUplinkPairingUriOptions,
): string {
  const relayUrl = normalizeRelayBaseUrl(input.relayUrl, options);
  if (!relayUrl) throw new Error("Invalid relayUrl for OOB pairing URI");
  if (!SPACE_ID_RE.test(input.spaceId)) throw new Error("Invalid spaceId for OOB pairing URI");
  const token = input.enrollToken.trim().toLowerCase();
  if (!TOKEN_64HEX_RE.test(token)) throw new Error("Invalid enrollToken for OOB pairing URI");
  if (!B64URL_RE.test(input.pairingSecret.trim())) throw new Error("Invalid pairingSecret for OOB pairing URI");
  if (!B64URL_RE.test(input.ownerPub.trim())) throw new Error("Invalid ownerPub for OOB pairing URI");
  if (!Number.isSafeInteger(input.rootEpoch) || input.rootEpoch < 1) throw new Error("Invalid rootEpoch");

  const params = new URLSearchParams();
  params.set("url", relayUrl);
  params.set("space", input.spaceId);
  params.set("token", token);
  params.set("secret", input.pairingSecret.trim());
  params.set("owner", input.ownerPub.trim());
  params.set("epoch", String(input.rootEpoch));
  params.set("type", input.deviceType);
  if (input.fingerprint) {
    const fp = input.fingerprint.trim().toLowerCase();
    if (!FINGERPRINT_RE.test(fp)) throw new Error("Invalid fingerprint for OOB pairing URI");
    params.set("fp", fp);
  }
  if (input.name?.trim()) {
    const name = input.name.trim();
    if (name.length > 128) throw new Error("Invalid name for OOB pairing URI");
    params.set("name", name);
  }
  return `elo-uplink://pair/v1?${params.toString()}`;
}
