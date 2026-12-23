import { ACTIVITY_REDACTED } from "../../shared/activity";
import { redactSecretLines } from "../../shared/bot-text-scan";

const credentialReference = /\/(?:v1\/)?guest\/[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])|sk-[A-Za-z0-9_-]{16,}|\b(?:keychain|credential|secret|op):\/\/|\b[a-z][a-z\d+.-]*:\/\/[^\s/?#@]+@/iu;

export function createMobileTextRedactor(secrets: readonly string[] = []) {
  const containsCredential = (value: string) =>
    credentialReference.test(value) || secrets.some((secret) => secret && value.includes(secret));
  return (value: string) => {
    if (containsCredential(value)) return ACTIVITY_REDACTED;
    // Addresses or provider data can percent-encode credentials. Inspect them without changing safe text.
    const decoded = value.replace(/(?:%[\da-f]{2})+/giu, (run) => {
      try { return decodeURIComponent(run); } catch { return run; }
    });
    if (decoded !== value && (containsCredential(decoded) || redactSecretLines(decoded) !== decoded)) return ACTIVITY_REDACTED;
    return redactSecretLines(value, ACTIVITY_REDACTED);
  };
}
