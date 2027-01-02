// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The hover card's "latest reply" (Orca's thread response preview): the last thing the Agent in a
// terminal session said, read from the end of its own record with the reader the phone's chat view
// uses. Read only when a card asks, a small tail at a time, four hosts at once at most, and one read
// per session, event, preview mode, and language in flight.
import {
  ACTIVITY_PREVIEW_HEAD_BYTES,
  ACTIVITY_PREVIEW_MAX_CHARS,
  ACTIVITY_PREVIEW_TAIL_BYTES,
  ACTIVITY_REDACTED,
  type ActivityPreview,
  type ActivityPreviewInput,
} from "../../shared/activity";
import { redactSecretLines } from "../../shared/bot-text-scan";
import { stripAttachmentContextBlock } from "../../shared/attachments";
import type { ActivityAiSummaryService } from "./activity-ai-summary";
import type { Language } from "../../shared/contracts";

/** What `MobileSessionChat.read` answers: a page of the record's rows, or why there is none. */
type RecordPage = { available?: unknown; reason?: unknown; events?: unknown; headEvents?: unknown; agentSessionID?: unknown; identity?: unknown; nativeTitle?: unknown };
type ReadRecord = (input: { hostId: string; sessionId: string; cursor: string }) => Promise<unknown>;

const previewCopy = {
  en: {
    redacted: "[Redacted: may contain a secret]",
    unavailable: "The agent's session record is unavailable.",
    noReply: "There is no agent reply at the end of the session record.",
  },
  "zh-CN": {
    redacted: ACTIVITY_REDACTED,
    unavailable: "读不到 Agent 的会话记录",
    noReply: "记录末尾没有 Agent 的回复",
  },
};

function unavailablePreview(language: Language, reason: unknown): ActivityPreview {
  // Older session backends can return Chinese diagnostics without a locale or an error code.
  const usable = typeof reason === "string" && reason.trim() && (language !== "en" || !/\p{Script=Han}/u.test(reason));
  return { available: false, reason: usable ? reason : previewCopy[language].unavailable };
}

/**
 * The Agent's last reply in a page of its record, if the page holds one, with every line that looks
 * like it holds a key hidden (Bot export's whole policy) before it is clipped, kept or sent.
 */
export function latestAssistantText(events: unknown, language: Language = "en", redact?: RedactText): { text: string; at?: string } | undefined {
  if (!Array.isArray(events)) return undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index] as { kind?: unknown; text?: unknown; at?: unknown } | null;
    if (!event || event.kind !== "assistant" || typeof event.text !== "string") continue;
    const reply = stripAttachmentContextBlock(event.text);
    if (!reply.trim()) continue;
    const text = (redact?.(reply) ?? redactSecretLines(reply, previewCopy[language].redacted)).trim();
    return { text: clipPreview(text), ...(typeof event.at === "string" ? { at: event.at } : {}) };
  }
  return undefined;
}

const ACTIVITY_TITLE_MAX_CHARS = 36;
export const NATIVE_TITLE_MAX_CHARS = 48;
const ACTIVITY_SUMMARY_MAX_CHARS = 240;
const LEADING_FILLER = /^(?:(?:请|麻烦|可以|能不能|帮我|帮忙|你可以看|你看下?|看下|看一下|首先|先|再|然后|现在|继续|请问)[，,：:\s]*)+/u;
const EN_LEADING_FILLER = /^(?:(?:please|can you|could you|help me|let'?s)\s+)+/iu;
const SIMPLE_ACK = /^(?:继续|好的?|行|嗯|收到|明白|可以|ok(?:ay)?|yes|sure|go ahead|continue|done|thanks?)[。！!.?？\s]*$/iu;
const BARE_SLASH_COMMAND = /^\/[a-z][a-z0-9_-]*(?:\s+[^\s]{1,40})?$/iu;
const NATIVE_TITLE_CONTROLS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const NATIVE_TITLE_PLACEHOLDER = /^(?:无标题|新(?:会话|对话|聊天)|untitled(?:\s+(?:chat|conversation|session))?|new\s+(?:chat|conversation|session))$/iu;
const STAGED_IMAGE_PATH = /(?:['"]?(?:\/[^\s'"]*moshi-hub-images[^\s'"]*|\/[^\s'"]+\.(?:png|jpe?g|gif|webp))['"]?)/giu;
/** What Codex records as user messages but the user never typed: its context and instructions. */
const CODEX_INJECTED_USER = /^\s*(?:<environment_context>|<user_instructions>|<permissions instructions>|# AGENTS\.md instructions for )/u;

export function isInjectedUserTranscriptMessage(text: string): boolean {
  return CODEX_INJECTED_USER.test(text);
}

export function isSimpleAckTranscriptMessage(text: string): boolean {
  return SIMPLE_ACK.test(text.trim());
}

/** Sanitize a native agent title (Antigravity conversation_summaries, Claude ai/custom-title, Codex thread_name). */
export function sanitizeNativeAgentTitle(raw: unknown, redact?: RedactText, max = NATIVE_TITLE_MAX_CHARS): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = stripAttachmentContextBlock(raw).replace(NATIVE_TITLE_CONTROLS, " ").replace(/\s+/gu, " ").trim();
  if (!cleaned) return undefined;
  const redacted = redact?.(cleaned) ?? redactSecretLines(cleaned, ACTIVITY_REDACTED);
  if (redacted !== cleaned || redacted.includes(ACTIVITY_REDACTED)) return undefined;
  if (NATIVE_TITLE_PLACEHOLDER.test(cleaned)) return undefined;
  return clipPreview(cleaned, max);
}

function stripMarkdownNoise(raw: string): string {
  return stripAttachmentContextBlock(raw)
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/`([^`\n]+)`/gu, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/<[^>]+>/gu, " ")
    .replace(/^[#>*\-\s]+/gmu, "")
    .replace(/[*_~]+/gu, "")
    .replace(STAGED_IMAGE_PATH, " ")
    .replace(/(?:\/[A-Za-z0-9._-]+){3,}(?:\.[A-Za-z0-9]+)?/gu, " ")
    .replace(/https?:\/\/\S+/giu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Extract a short semantic task title from the earliest meaningful user ask in the record page. */
export function extractActivityTitle(events: unknown, redact?: RedactText): string | undefined {
  if (!Array.isArray(events)) return undefined;
  let fallback: string | undefined;
  for (const item of events) {
    const event = item as { kind?: unknown; text?: unknown } | null;
    if (!event || event.kind !== "user" || typeof event.text !== "string") continue;
    if (isInjectedUserTranscriptMessage(event.text)) continue;
    // Remove the entire block before splitting it into title candidates.
    const prompt = stripAttachmentContextBlock(event.text);
    const redacted = redact?.(prompt) ?? redactSecretLines(prompt, ACTIVITY_REDACTED);
    if (!redacted.trim() || redacted.includes(ACTIVITY_REDACTED)) continue;
    const lines = redacted
      .replace(/```[\s\S]*?```/gu, "\n")
      .split(/\r?\n/u)
      .map((line) => stripMarkdownNoise(line))
      .filter((line) => line.length >= 2);
    for (const line of lines) {
      const cleaned = line
        .replace(LEADING_FILLER, "")
        .replace(EN_LEADING_FILLER, "")
        .replace(/[。！？.!?:：]+$/u, "")
        .trim();
      if (!cleaned) continue;
      if (SIMPLE_ACK.test(cleaned) || BARE_SLASH_COMMAND.test(cleaned)) {
        fallback ??= clipPreview(cleaned, ACTIVITY_TITLE_MAX_CHARS);
        continue;
      }
      const firstSentence = cleaned.split(/[。！？\n]|(?:\.\s)/u)[0]?.trim() || cleaned;
      return clipPreview(firstSentence, ACTIVITY_TITLE_MAX_CHARS);
    }
  }
  return fallback;
}

/** Produce a compact plain-text summary when cleaner or shorter than raw assistant markdown. */
export function extractActivitySummary(assistantText: string): string | undefined {
  const cleaned = stripMarkdownNoise(assistantText);
  if (!cleaned) return undefined;
  const clipped = clipPreview(cleaned, ACTIVITY_SUMMARY_MAX_CHARS);
  return clipped === assistantText.trim() ? undefined : clipped;
}

/** Latest model identifier recorded on any event in the session page. */
export function extractActivityModel(events: unknown, redact?: RedactText): string | undefined {
  if (!Array.isArray(events)) return undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index] as { model?: unknown } | null;
    if (event && typeof event.model === "string" && event.model.trim()) {
      return (redact?.(event.model) ?? event.model).trim().slice(0, 80);
    }
  }
  return undefined;
}

/** Extract a brief progress clue from checklist markers or recent tool calls in the tail. */
export function extractActivityProgress(events: unknown, assistantText?: string, redact?: RedactText): string | undefined {
  if (assistantText) {
    const checked = (assistantText.match(/^\s*[-*]\s+\[[xX]\]/gmu) ?? []).length;
    const unchecked = (assistantText.match(/^\s*[-*]\s+\[\s\]/gmu) ?? []).length;
    if (checked + unchecked >= 2) {
      return `${checked}/${checked + unchecked}`;
    }
  }
  if (!Array.isArray(events)) return undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index] as { kind?: unknown; name?: unknown } | null;
    if (event && event.kind === "tool" && typeof event.name === "string" && event.name.trim()) {
      return (redact?.(event.name) ?? event.name).trim().slice(0, 48);
    }
  }
  return undefined;
}

/** At most ACTIVITY_PREVIEW_MAX_CHARS, cut at a code point, with an ellipsis when cut. */
export function clipPreview(text: string, max = ACTIVITY_PREVIEW_MAX_CHARS): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max - 1);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

type RedactText = (text: string) => string;

export class ActivityPreviewReader {
  private running = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly inFlight = new Map<string, Promise<ActivityPreview>>();

  constructor(
    private readonly read: ReadRecord,
    private readonly options: {
      concurrency?: number;
      tailBytes?: number;
      headBytes?: number;
      aiSummary?: Pick<ActivityAiSummaryService, "summarize">
        & Partial<Pick<ActivityAiSummaryService, "isEnabled" | "peekTitle" | "loadCachedSummaries" | "cachedHostSummary">>;
      customTitleFor?: (sessionId: string) => string | undefined;
      getLanguage?: () => Language;
    } = {},
  ) {}

  preview(input: ActivityPreviewInput, language = this.options.getLanguage?.() ?? "en", redact?: RedactText): Promise<ActivityPreview> {
    const key = JSON.stringify([input.hostId, input.sessionId, input.useAiSummary ? "ai" : "raw", input.eventId ?? "", language, Boolean(redact)]);
    const known = this.inFlight.get(key);
    if (known) return known;
    const pending = this.readOnce(input, language, redact).then(async (preview): Promise<ActivityPreview> => {
      if (preview.available || !input.useAiSummary || !this.options.aiSummary?.cachedHostSummary) return preview;
      const cached = await this.options.aiSummary.cachedHostSummary({
        sessionId: input.sessionId, eventId: input.eventId, language,
      }).catch(() => undefined);
      if (!cached?.summary) return preview;
      const clean = (text: string) => redact?.(text) ?? text;
      const title = this.customTitle(input.sessionId, redact) ?? (cached.title && clean(cached.title));
      return {
        available: true, text: "", summarySource: "llm", summary: clean(cached.summary),
        ...(title && { title }), ...(cached.progress && { progress: clean(cached.progress) }),
      };
    }).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, pending);
    return pending;
  }

  private customTitle(sessionId: string, redact?: RedactText): string | undefined {
    const title = this.options.customTitleFor?.(sessionId)?.trim();
    if (!title) return undefined;
    return (redact ? redact(title) : title).trim() || undefined;
  }

  private async readOnce(input: ActivityPreviewInput, language: Language, redact?: RedactText): Promise<ActivityPreview> {
    await this.slot();
    let page: RecordPage;
    let preview: Extract<ActivityPreview, { available: true }>;
    let conversationId: string | undefined;
    let preferredTitle: string | undefined;
    try {
      page = await this.read({
        hostId: input.hostId,
        sessionId: input.sessionId,
        cursor: JSON.stringify({
          tail: this.options.tailBytes ?? ACTIVITY_PREVIEW_TAIL_BYTES,
          head: this.options.headBytes ?? ACTIVITY_PREVIEW_HEAD_BYTES,
        }),
      }) as RecordPage;
      if (page?.available !== true) {
        return unavailablePreview(language, page?.reason);
      }
      const latest = latestAssistantText(page.events, language, redact);
      if (!latest) return { available: false, reason: previewCopy[language].noReply };
      conversationId = typeof page.agentSessionID === "string" && page.agentSessionID.trim()
        ? page.agentSessionID.trim()
        : typeof page.identity === "string" && page.identity.trim()
          ? page.identity.trim()
          : undefined;
      preferredTitle = this.customTitle(input.sessionId, redact) ?? sanitizeNativeAgentTitle(page.nativeTitle, redact);
      const resolvedTitle = preferredTitle ?? extractActivityTitle(page.headEvents, redact) ?? extractActivityTitle(page.events, redact);
      const summary = extractActivitySummary(latest.text);
      const model = extractActivityModel(page.events, redact);
      const progress = extractActivityProgress(page.events, latest.text, redact);
      preview = {
        available: true,
        ...latest,
        ...(resolvedTitle ? { title: resolvedTitle } : {}),
        ...(summary ? { summary } : {}),
        ...(model ? { model } : {}),
        ...(progress ? { progress } : {}),
      };
    } catch (error) {
      return unavailablePreview(language, error instanceof Error ? error.message : String(error));
    } finally {
      this.release();
    }

    const aiService = this.options.aiSummary;
    const redactEvents = (list: unknown) => (Array.isArray(list) ? list.map((event) => {
      if (!event || typeof event !== "object") return event;
      const text = typeof event.text === "string" ? stripAttachmentContextBlock(event.text) : undefined;
      return {
        ...event,
        ...(text !== undefined ? { text: redact?.(text) ?? text } : {}),
        ...(redact && typeof event.name === "string" ? { name: redact(event.name) } : {}),
      };
    }) : list);

    if (input.useAiSummary === true && aiService) {
      try {
        const headEvents = Array.isArray(page.headEvents) && page.headEvents.length > 0 ? redactEvents(page.headEvents) : undefined;
        const ai = await aiService.summarize({
          sessionId: input.sessionId,
          language,
          ...(conversationId ? { conversationId } : {}),
          eventId: input.eventId,
          events: redactEvents(page.events),
          ...(headEvents ? { headEvents } : {}),
          // Keep eventless hashes identical for desktop and mobile, even if the outbound preview is stricter.
          fallbackText: redact ? latestAssistantText(page.events, language)?.text ?? preview.text : preview.text,
        });
        const aiTitle = ai?.title?.trim();
        const summary = ai?.summary?.trim();
        const progress = ai?.progress?.trim();
        if (aiTitle || summary || progress) {
          const title = preferredTitle ?? aiTitle;
          preview = {
            ...preview,
            ...(title ? { title } : {}),
            ...(summary ? { summary } : {}),
            ...(progress ? { progress } : {}),
            summarySource: "llm",
          };
          if (title) return preview;
        }
      } catch { /* Keep the rule-based preview if enrichment fails. */ }
    }

    // Preserve the conversation's locked initial AI title across working/waiting turns and fallback reads.
    if (!preferredTitle && aiService?.isEnabled?.() && aiService.peekTitle) {
      try {
        await aiService.loadCachedSummaries?.();
        const lockedTitle = aiService.peekTitle({
          sessionId: input.sessionId,
          language,
          ...(conversationId ? { conversationId } : {}),
        })?.trim();
        if (lockedTitle && (!redact || redact(lockedTitle) === lockedTitle)) {
          return { ...preview, title: lockedTitle };
        }
      } catch { /* Keep the rule-based title if cache lookup fails. */ }
    }
    return preview;
  }

  private slot(): Promise<void> {
    if (this.running < Math.max(1, this.options.concurrency ?? 4)) {
      this.running += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.waiting.push(() => {
      this.running += 1;
      resolve();
    }));
  }

  private release(): void {
    this.running -= 1;
    this.waiting.shift()?.();
  }
}
