export interface ChatCitation {
  id: string;
  messageId: string;
  role: "user" | "assistant" | "plan";
  quotedText: string;
  comment?: string;
  sourceLabel?: string;
  createdAt: number;
}

export function stripInvisibleChars(text: string): { cleaned: string; hadInvisible: boolean } {
  const cleaned = text.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu, "");
  return { cleaned, hadInvisible: cleaned !== text };
}

export function normalizeCitationQuote(raw: string, maxChars = 2000): string {
  const cleaned = stripInvisibleChars(raw).cleaned
    .replace(/\r\n?/g, "\n")
    .replace(/\n(?:[^\S\n]*\n)+/g, "\n\n")
    .trim();
  if (maxChars <= 0 || Number.isNaN(maxChars)) return "";
  if (cleaned.length <= maxChars) return cleaned;
  return Array.from(cleaned).slice(0, maxChars).join("").trimEnd();
}

export function createChatCitation(input: {
  messageId: string;
  role: ChatCitation["role"];
  rawText: string;
  comment?: string;
  sourceLabel?: string;
  now?: number;
}): ChatCitation | null {
  const quotedText = normalizeCitationQuote(input.rawText);
  if (!quotedText) return null;
  const comment = input.comment?.trim();
  const sourceLabel = input.sourceLabel?.trim();
  return {
    id: crypto.randomUUID(),
    messageId: input.messageId,
    role: input.role,
    quotedText,
    ...(comment && { comment }),
    ...(sourceLabel && { sourceLabel }),
    createdAt: input.now ?? Date.now(),
  };
}

export function updateCitationComment(citations: readonly ChatCitation[], id: string, comment: string): ChatCitation[] {
  const trimmed = comment.trim();
  return citations.map((citation) => {
    if (citation.id !== id) return citation;
    const { comment: _previous, ...rest } = citation;
    return trimmed ? { ...rest, comment: trimmed } : rest;
  });
}

export function removeCitation(citations: readonly ChatCitation[], id: string): ChatCitation[] {
  return citations.filter((citation) => citation.id !== id);
}

export function formatPromptWithCitations(promptText: string, citations: readonly ChatCitation[]): string {
  if (!citations.length) return promptText;
  const blocks = citations.map(({ quotedText, sourceLabel, comment }) => {
    const label = stripInvisibleChars(sourceLabel ?? "").cleaned.replace(/\s+/g, " ").trim();
    const quote = normalizeCitationQuote(quotedText).split("\n")
      .map((line) => line ? `> ${line}` : ">").join("\n");
    const note = comment?.trim();
    return [label, quote, note && `Note: ${note}`].filter(Boolean).join("\n\n");
  });
  if (promptText) blocks.push(promptText);
  return blocks.join("\n\n");
}

export function isChatCitation(value: unknown): value is ChatCitation {
  if (!value || typeof value !== "object") return false;
  const citation = value as Partial<ChatCitation>;
  return typeof citation.id === "string" && citation.id.length > 0
    && typeof citation.messageId === "string"
    && (citation.role === "user" || citation.role === "assistant" || citation.role === "plan")
    && typeof citation.quotedText === "string" && !!stripInvisibleChars(citation.quotedText).cleaned.trim()
    && (citation.comment === undefined || typeof citation.comment === "string")
    && (citation.sourceLabel === undefined || typeof citation.sourceLabel === "string")
    && typeof citation.createdAt === "number" && Number.isFinite(citation.createdAt);
}

export function serializeCitationsClipboardPayload(citations: readonly ChatCitation[]): string {
  return JSON.stringify(citations);
}

export function parseCitationsClipboardPayload(text: string): ChatCitation[] {
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.filter(isChatCitation) : [];
  } catch {
    return [];
  }
}
