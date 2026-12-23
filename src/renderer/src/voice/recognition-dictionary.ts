export const RECOGNITION_TERMS_LIMIT = 240;

export function mergeRecognitionTerms(
  current: string,
  fileText: string,
  format: "text" | "csv",
): { value: string; added: number; omitted: number } {
  const existing = current.split(/[,，、;；\r\n\t]+/u).map((term) => term.trim()).filter(Boolean);
  const incoming = format === "csv"
    ? fileText.split(/\r?\n/u).map((line) => line.split(",", 1)[0]?.replace(/^"|"$/gu, "").trim() ?? "")
    : fileText.split(/[,，、;；\r\n\t]+/u).map((term) => term.trim());
  const terms = [...existing];
  const seen = new Set(existing.map((term) => term.toLocaleLowerCase()));
  let added = 0;
  let omitted = 0;
  for (const term of incoming) {
    if (!term || /^(?:词语|词条|term|word)$/iu.test(term)) continue;
    if (term.length > 64 || /[\u0000-\u001f]/u.test(term)) { omitted += 1; continue; }
    const key = term.toLocaleLowerCase();
    if (seen.has(key)) continue;
    const next = [...terms, term].join(", ");
    if (next.length > RECOGNITION_TERMS_LIMIT) { omitted += 1; continue; }
    terms.push(term);
    seen.add(key);
    added += 1;
  }
  return { value: terms.join(", "), added, omitted };
}
