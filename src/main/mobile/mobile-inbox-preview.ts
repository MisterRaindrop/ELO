import { isActivityFocusTarget, type ActivityPreview } from "../../shared/activity";
import type { Language } from "../../shared/contracts";
import type { ActivityPreviewReader } from "../activity/activity-preview";
import { createMobileTextRedactor } from "./mobile-credential-text";

const unavailableReason = {
  en: "The agent's session record is unavailable.",
  "zh-CN": "读不到 Agent 的会话记录",
};

export function createMobileInboxPreviewHandler(deps: {
  activityPreview: Pick<ActivityPreviewReader, "preview">;
  getLanguage: () => Language;
  getProviderSecrets?(): Promise<readonly string[]>;
}) {
  return async (input: unknown): Promise<ActivityPreview> => {
    if (Array.isArray(input) || !isActivityFocusTarget(input) || !input.hostId.trim() || !input.sessionId.trim()) {
      throw new Error("Invalid Inbox preview request");
    }
    const { hostId, sessionId, eventId, useAiSummary } = input as typeof input & { eventId?: unknown; useAiSummary?: unknown };
    if (eventId !== undefined && (typeof eventId !== "string" || eventId.length > 65_536)) {
      throw new Error("Invalid Inbox preview event ID");
    }
    if (useAiSummary !== undefined && typeof useAiSummary !== "boolean") {
      throw new Error("Invalid Inbox preview AI summary flag");
    }

    let language: Language = "en";
    try {
      language = deps.getLanguage();
      const redact = createMobileTextRedactor(await deps.getProviderSecrets?.());
      // Inbox uses a synthetic ID for marking eventless rows. Desktop keys those previews by reply text.
      const preview = await deps.activityPreview.preview({
        hostId, sessionId, eventId: eventId?.startsWith("state:") ? undefined : eventId, useAiSummary,
      }, language, deps.getProviderSecrets ? redact : undefined);
      if (preview.available === true && typeof preview.text === "string") {
        const result: Extract<ActivityPreview, { available: true }> = { available: true, text: redact(preview.text) };
        for (const field of ["at", "title", "summary", "model", "progress"] as const) {
          const value = preview[field];
          if (typeof value === "string") result[field] = redact(value);
        }
        if (preview.summarySource === "llm" || preview.summarySource === "rule") result.summarySource = preview.summarySource;
        return result;
      }
    } catch {
      // The preview reader can fail while resolving the session or reading its record.
    }
    // Unavailable previews can carry diagnostics from the local or remote record reader.
    return { available: false, reason: unavailableReason[language] };
  };
}
