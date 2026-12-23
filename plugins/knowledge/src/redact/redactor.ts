// Masks secrets before anything reaches the raw layer's disk (DESIGN §8.2 脱敏). Every match becomes
// `[已脱敏:<类型>:<8位短码>]`; the code is an HMAC of the value under a per-install key, so the same
// value always gets the same code (a conversation still lines up) and the value cannot be recovered.
//
// What is deliberately NOT masked (false-positive guards, see redactor.test.ts):
// - git SHAs and other plain lowercase hex digests (sha1/sha256), UUIDs: they are ids, not secrets,
//   and transcripts are full of them. A hex value that sits in a secret assignment (`TOKEN=…`,
//   `password: …`) is still masked by the assignment rules.
// - file paths and URLs without credentials, CamelCase / snake_case identifiers, code such as
//   `token = getToken()` or `password: string`, ssh public keys, `sha512-…` integrity strings.
// - `data:<mime>;base64,` payloads are cut to a short marker (not a secret, but large and useless).
// - e-mail addresses and private IPs only when `contacts` is on.

import { createHmac } from "node:crypto";

export interface RedactorOptions {
  /** Per-install HMAC key; the short codes depend on it. */
  key: string;
  /** Also mask e-mail addresses and private (RFC 1918) IPv4 addresses. */
  contacts?: boolean;
  /** Words always masked (matched case-insensitively, whole occurrences). */
  always?: string[];
  /** Values never masked, even when a rule matches them exactly. */
  never?: string[];
}

export type Redact = (text: string) => string;

const MARK = "[已脱敏:";

/**
 * Markers are held as `\u0000<n>\u0000` placeholders while the rules run, so no later rule can match
 * inside one (`github-token:` would otherwise look like a `token:` assignment); a value may not start
 * at a placeholder.
 */
const NOT_MARKED = "(?!\\u0000)";
const EXISTING_MARKER = /\[已(?:脱敏:[a-z0-9-]+:[0-9a-f]{8}|省略:\d+字符)\]/gu;

/** Words that, after `token =` or `password:`, mean code rather than a secret. */
const CODE_WORDS = new Set([
  "true", "false", "null", "none", "nil", "undefined", "await", "new", "this", "self", "string", "str",
  "number", "int", "bool", "boolean", "bytes", "any", "unknown", "object", "optional", "option", "return",
  "function", "const", "let", "var", "required", "yes", "no", "on", "off", "empty", "redacted", "xxx",
  "xxxx", "changeme", "placeholder", "secret", "password", "token", "required", "env", "process", "os",
]);

export function createRedactor(options: RedactorOptions): Redact {
  const never = new Set((options.never ?? []).map((word) => word.trim()).filter(Boolean));
  const always = (options.always ?? []).map((word) => word.trim()).filter((word) => word.length > 0);
  const codes = new Map<string, string>();
  const code = (value: string): string => {
    let found = codes.get(value);
    if (!found) {
      found = createHmac("sha256", options.key).update(value).digest("hex").slice(0, 8);
      if (codes.size > 50_000) codes.clear();
      codes.set(value, found);
    }
    return found;
  };
  let held: string[] = [];
  const hold = (marker: string): string => `\u0000${held.push(marker) - 1}\u0000`;
  const mask = (type: string, value: string): string => (never.has(value) ? value : hold(`${MARK}${type}:${code(value)}]`));

  const alwaysPattern = always.length
    ? new RegExp(always.sort((a, b) => b.length - a.length).map(escapeRegExp).join("|"), "giu")
    : undefined;

  return (input: string): string => {
    if (!input) return input;
    held = [];
    // A NUL never belongs in text; it is the placeholder delimiter here.
    let text = input.replace(/\u0000/gu, "\uFFFD").replace(EXISTING_MARKER, (marker) => hold(marker));
    if (alwaysPattern) text = text.replace(alwaysPattern, (value) => mask("custom", value.toLowerCase()));

    // Large inline payloads first, so the entropy rule does not chew through megabytes of base64.
    text = text.replace(/\bdata:([a-z]+\/[\w.+-]+);base64,([A-Za-z0-9+/=]{64,})/giu,
      (_all, mime: string, body: string) => `data:${mime};base64,${hold(`[已省略:${body.length}字符]`)}`);

    // Private key blocks, also when the END line was cut off.
    text = text.replace(/-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY-----(?:[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|[A-Za-z0-9+/=\s:,.-]*)/gu,
      (value, kind: string) => mask(kind ? `${kind.trim().toLowerCase().replace(/\s+/gu, "-")}-private-key` : "private-key", value));

    // Well-known token formats.
    text = text.replace(/\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[A-Z0-9]{16}\b/gu, (value) => mask("aws-key", value));
    text = text.replace(/\bsk-(?:ant-|proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/gu, (value) => mask("api-key", value));
    text = text.replace(/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/gu, (value) => mask("stripe-key", value));
    text = text.replace(/\bgh[pousr]_[A-Za-z0-9]{30,}\b/gu, (value) => mask("github-token", value));
    text = text.replace(/\bgithub_pat_[A-Za-z0-9_]{30,}\b/gu, (value) => mask("github-token", value));
    text = text.replace(/\bglpat-[A-Za-z0-9_-]{16,}\b/gu, (value) => mask("gitlab-token", value));
    text = text.replace(/\bxox[abposr]-[A-Za-z0-9-]{10,}/gu, (value) => mask("slack-token", value));
    text = text.replace(/\bAIza[A-Za-z0-9_-]{30,}/gu, (value) => mask("google-key", value));
    text = text.replace(/\b(?:npm_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{50,})\b/gu, (value) => mask("api-key", value));
    text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu, (value) => mask("jwt", value));

    // Authorization headers: keep the scheme, mask the credential.
    text = text.replace(new RegExp(`\\b(Bearer|Basic|Token)(\\s+)${NOT_MARKED}([A-Za-z0-9._~+/=-]{12,})`, "gu"),
      (all, scheme: string, space: string, value: string) => (isCredentialLike(value) ? `${scheme}${space}${mask("bearer", value)}` : all));

    // Passwords inside URLs: scheme://user:password@host.
    text = text.replace(new RegExp(`(\\b[a-z][a-z0-9+.-]*://[^\\s/:@"'<>]+:)${NOT_MARKED}([^\\s/@"'<>]+)@`, "giu"),
      (_all, head: string, value: string) => `${head}${mask("url-password", value)}@`);

    // .env style and inline environment assignments: NAME=value where NAME says it is a secret.
    text = text.replace(new RegExp(`\\b((?:export\\s+)?([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)[A-Z0-9_]*)\\s*=\\s*)${NOT_MARKED}("[^"\\n]*"|'[^'\\n]*'|[^\\s"'\`;|&]+)`, "gu"),
      (all, head: string, name: string, raw: string) => (/(?:_PATH|_FILE|_DIR|_ID|_NAME|_URL|_TYPE|_LENGTH|_SIZE|_COUNT|_HEADER|_ENV)$/u.test(name) || /MONKEY|KEYBOARD|KEYCHAIN/u.test(name)
        ? all
        : maskAssigned(all, head, raw, "env-secret", mask)));

    // Assignments in code, config and commands: password=…, token: "…", --password …
    text = text.replace(new RegExp(`((?:\\b|_)(?:password|passwd|passphrase|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|auth[_-]?token|api[_-]?key|apikey|access[_-]?key|private[_-]?key)["']?\\s*(?:=|:|=>)\\s*)${NOT_MARKED}("[^"\\n]*"|'[^'\\n]*'|[^\\s"',;)}\\]]+)`, "giu"),
      (all, head: string, raw: string) => maskAssigned(all, head, raw, "password", mask));
    text = text.replace(new RegExp(`(--(?:password|passwd|token|secret|api-key|apikey|access-token)(?:=|\\s+))${NOT_MARKED}("[^"\\n]*"|'[^'\\n]*'|[^\\s"';|&]+)`, "giu"),
      (all, head: string, raw: string) => maskAssigned(all, head, raw, "password", mask));

    if (options.contacts) {
      text = text.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/gu,
        (value) => (/^git@/iu.test(value) ? value : mask("email", value)));
      text = text.replace(/(?<![\d.])(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}(?![\d.]*\d)/gu,
        (value) => (validIp(value) ? mask("private-ip", value) : value));
    }

    // Anything else that looks like a random credential.
    text = text.replace(/(?<![A-Za-z0-9+/_=.-])[A-Za-z0-9+/_=-]{32,}(?![A-Za-z0-9+/_=-])/gu, (value, offset: number, whole: string) => {
      if (!isHighEntropySecret(value)) return value;
      // ssh public keys and subresource-integrity hashes are public.
      if (/^sha(?:1|256|384|512)-/u.test(value)) return value;
      if (/(?:ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-nistp\d+)\s+$/u.test(whole.slice(Math.max(0, offset - 24), offset))) return value;
      return mask("high-entropy", value);
    });
    return text.replace(/\u0000(\d+)\u0000/gu, (_all, index: string) => held[Number(index)] ?? "");
  };
}

function maskAssigned(all: string, head: string, raw: string, type: string, mask: (type: string, value: string) => string): string {
  const quote = raw[0] === "\"" || raw[0] === "'" ? raw[0] : "";
  const value = quote ? raw.slice(1, -1) : raw;
  if (!value || value.length < 3 || value.includes("\u0000")) return all;
  if (!quote && !looksLikeLiteral(value)) return all;
  if (quote && isPlaceholder(value)) return all;
  return `${head}${quote}${mask(type, value)}${quote}`;
}

/** An unquoted value after `token=`: a literal, not code (`getToken()`, `os.environ[…]`, a type name). */
function looksLikeLiteral(value: string): boolean {
  if (isPlaceholder(value)) return false;
  if (CODE_WORDS.has(value.toLowerCase())) return false;
  if (/[(<>{}[\]]/u.test(value)) return false;
  // `a.b.c` attribute access or a call chain, unless it has digits or symbols like a password.
  if (/^[A-Za-z_][A-Za-z_]*(?:\.[A-Za-z_][A-Za-z_]*)+$/u.test(value)) return false;
  return true;
}

function isPlaceholder(value: string): boolean {
  return /^(?:\$\{?[A-Za-z_][\w]*\}?|\$\(.*\)|%[A-Za-z_]\w*%|<[^>]*>|\*+|x+|\.\.\.|…|process\.env\..*|os\.environ.*|env\(.*)$/iu.test(value)
    || /^\{\{.*\}\}$/u.test(value);
}

function isCredentialLike(value: string): boolean {
  if (CODE_WORDS.has(value.toLowerCase())) return false;
  return /\d/u.test(value) || /[A-Z]/u.test(value) && /[a-z]/u.test(value);
}

/**
 * A run of ≥32 token characters that is random enough to be a secret. Plain lowercase hex (git SHAs,
 * digests), UUIDs, paths and identifiers made of words are left alone.
 */
export function isHighEntropySecret(value: string): boolean {
  if (value.length < 32) return false;
  if (/^[0-9a-f]+$/u.test(value) || /^[0-9A-F]+$/u.test(value)) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) return false;
  // Moshi raw session keys (`<hostId>/<agent>/<uuid-or-hex-id>`), only when the host segment itself is not a random secret.
  if (isMoshiSessionKey(value)) return false;
  if (/^[\d_-]+$/u.test(value)) return false;
  // Model API object ids (tool calls, messages, requests) are ids, not credentials.
  if (/^(?:toolu|srvtoolu|msg|req|call|chatcmpl|resp|run|thread|asst|file|batch)_[A-Za-z0-9]+$/u.test(value)) return false;
  // Identifiers made of words (TestAppendOnlyWriterHandles2And3): mostly runs of 3+ lowercase letters.
  const wordy = (value.match(/[A-Z]?[a-z]{3,}/gu) ?? []).reduce((sum, word) => sum + word.length, 0);
  if (wordy >= value.length * 0.6) return false;
  const digits = (value.match(/\d/gu) ?? []).length;
  const upper = (value.match(/[A-Z]/gu) ?? []).length;
  const lower = (value.match(/[a-z]/gu) ?? []).length;
  // Words joined by separators (some_long_identifier_name, a-kebab-case-slug, path/like/this).
  const parts = value.split(/[-_/.+=]+/u).filter(Boolean);
  if (parts.length >= 3 && parts.every((part) => /^[A-Za-z][a-z]+$|^[A-Z]+$|^\d{1,4}$/u.test(part))) return false;
  if (value.includes("/") && parts.length >= 2 && parts.filter((part) => /^[a-z][a-z0-9]*$|^[A-Z][a-z]+$/u.test(part)).length >= parts.length / 2) return false;
  // CamelCase identifiers: few digits and long lowercase runs.
  if (digits < 2) return false;
  const classes = (digits > 0 ? 1 : 0) + (upper > 0 ? 1 : 0) + (lower > 0 ? 1 : 0);
  if (classes < 2) return false;
  if (classes === 2 && upper === 0 && !/[+/]/u.test(value)) {
    // lowercase + digits: hex-ish ids with a few non-hex letters are still ids unless very random.
    if (entropy(value) < 4.3) return false;
  }
  return entropy(value) >= 3.8;
}

function isMoshiSessionKey(value: string): boolean {
  const segments = value.split("/");
  if (segments.length !== 3) return false;
  const [hostPart, agent, sessionPart] = segments;
  if (agent !== "claude" && agent !== "codex") return false;
  if (!/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,64})$/u.test(sessionPart)) return false;
  if (!/^[A-Za-z0-9._-]{1,64}$/u.test(hostPart)) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(hostPart)) return true;
  if (hostPart.length >= 20) {
    const digits = (hostPart.match(/\d/gu) ?? []).length;
    const upper = (hostPart.match(/[A-Z]/gu) ?? []).length;
    const lower = (hostPart.match(/[a-z]/gu) ?? []).length;
    const classes = (digits > 0 ? 1 : 0) + (upper > 0 ? 1 : 0) + (lower > 0 ? 1 : 0);
    if (digits >= 2 && classes >= 3 && entropy(hostPart) >= 3.6) return false;
    if (hostPart.length >= 32 && isHighEntropySecret(hostPart)) return false;
  }
  return true;
}

function entropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

function validIp(value: string): boolean {
  return value.split(".").every((part) => Number(part) <= 255);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
