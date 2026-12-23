// Webhook ids, random secrets and constant-time verification. Generic hooks store a SHA-256 hash;
// provider hooks keep the original secret in Keychain for HMAC or provider token verification.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { WEBHOOK_SECRET_PREFIX } from "../../shared/bot-connectors";

const ALPHANUMERIC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** `length` letters and digits, each uniformly random (bytes past the last whole alphabet are dropped). */
function randomAlphanumeric(length: number): string {
  let text = "";
  const limit = 256 - (256 % ALPHANUMERIC.length);
  while (text.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte >= limit) continue;
      text += ALPHANUMERIC[byte % ALPHANUMERIC.length];
      if (text.length === length) break;
    }
  }
  return text;
}

export function newHookId(): string {
  return `wh_${randomAlphanumeric(16)}`;
}

export function newCallId(): string {
  return `call_${randomAlphanumeric(20)}`;
}

/** 256 random bits. */
export function newWebhookSecret(): string {
  return `${WEBHOOK_SECRET_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function hashWebhookSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

// Compared against when the hook doesn't exist, so that answer takes as long as a wrong secret.
const NO_HOOK_HASH = hashWebhookSecret(`${WEBHOOK_SECRET_PREFIX}no-such-hook`);

/** Whether `candidate` is the secret whose hash is `hash`, in constant time; false for a missing hook or secret. */
export function webhookSecretMatches(candidate: string | null, hash: string | null | undefined): boolean {
  const expected = Buffer.from(hash && /^[0-9a-f]{64}$/u.test(hash) ? hash : NO_HOOK_HASH, "hex");
  const actual = Buffer.from(hashWebhookSecret(candidate ?? ""), "hex");
  const same = timingSafeEqual(expected, actual);
  return same && Boolean(hash) && candidate !== null && candidate.length > 0;
}

const SECRET_IN_TEXT = new RegExp(`${WEBHOOK_SECRET_PREFIX}[A-Za-z0-9_-]{8,}`, "gu");
export const REDACTED_WEBHOOK_SECRET = "[moshi webhook secret]";

/** The text with any webhook secret in it replaced: the one given, and anything shaped like one. */
export function redactWebhookSecrets(text: string, secret?: string | null): string {
  let own = secret ? text.split(secret).join(REDACTED_WEBHOOK_SECRET) : text;
  // Also scrub encoded text that remains inside a decoded value (or a plain-text body).
  // Each ASCII secret character may be literal, JSON Unicode escaped, or percent encoded.
  if (secret && own.length >= secret.length && /\\u[0-9a-f]{4}|%[0-9a-f]{2}/iu.test(own)) {
    const hexPattern = (hex: string): string => hex.replace(/[a-f]/gu, (char) => `[${char}${char.toUpperCase()}]`);
    const pattern = [...secret].map((char) => {
      const literal = char.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const hex = char.charCodeAt(0).toString(16);
      return `(?:${literal}|\\\\u${hexPattern(hex.padStart(4, "0"))}|%${hexPattern(hex)})`;
    }).join("");
    own = own.replace(new RegExp(pattern, "gu"), REDACTED_WEBHOOK_SECRET);
  }
  return own.replace(SECRET_IN_TEXT, REDACTED_WEBHOOK_SECRET);
}

/** The provider token is compared through fixed-size hashes; no length-dependent secret comparison. */
export function providerTokenMatches(candidate: string | undefined, secret: string): boolean {
  return webhookSecretMatches(candidate ?? null, hashWebhookSecret(secret));
}

/** GitHub signs the exact bytes, before decoding, JSON parsing or redaction. */
export function githubSignatureMatches(signature: string | undefined, secret: string, body: Buffer): boolean {
  const expected = createHmac("sha256", secret).update(body).digest();
  const valid = typeof signature === "string" && /^sha256=[a-fA-F0-9]{64}$/u.test(signature);
  const actual = valid ? Buffer.from(signature.slice(7), "hex") : Buffer.alloc(32);
  return timingSafeEqual(expected, actual) && valid;
}
