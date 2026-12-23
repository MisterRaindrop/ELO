// The secret checks Moshi applies before text leaves where it was written: what goes to a model,
// what a Bot keeps in memory or carries in an export, and what an activity preview or notification
// shows. One module, so they cannot drift apart.
import { redactVoiceSecrets } from "./voice";

/** Credentials that commonly show on a terminal, blanked before the text goes to a model. */
export function redactSecrets(text: string): string {
  return redactVoiceSecrets(text)
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gu, "[credential omitted]")
    .replace(/\b(?:glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{30,})\b/gu, "[credential omitted]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gu, "Bearer [credential omitted]")
    .replace(/\b((?:password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*)(?!\[credential omitted\])["']?[^\s"',;]+/giu, "$1[credential omitted]")
    .replace(/(:\/\/[^\s/:@]+:)[^\s/@]+@/gu, "$1[credential omitted]@");
}

/**
 * A credential named with its value, in Chinese or English ("服务器密码：Abc@123", "my password is
 * hunter2", "API key 是 sk-…"). Naming the kind alone ("不要在代码里写 API key") is fine.
 */
const NAMED_SECRET = /(?:密码|口令|密钥|私钥|秘钥|令牌|token|api[\s_-]?key|access[\s_-]?key|secret|password|passwd|pwd|passphrase)\s*(?:是|为|=|:|：|is|was)\s*["'“‘「]?[^\s"'”’」，。,;；]{3,}/iu;

/** Whether text explicitly names a credential with a value (English or Chinese). */
export function hasNamedSecret(text: string): boolean {
  return NAMED_SECRET.test(text);
}

/** Text the usual redaction would blank, or that names a credential with its value, is not kept at all. */
export function holdsSecret(text: string): boolean {
  return redactSecrets(text) !== text || NAMED_SECRET.test(text);
}
