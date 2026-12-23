import { describe, expect, it, vi } from "vitest";
import { ACTIVITY_REDACTED } from "../../shared/activity";
import type { Language } from "../../shared/contracts";
import { ActivityPreviewReader } from "../activity/activity-preview";
import { createMobileInboxPreviewHandler } from "./mobile-inbox-preview";

const target = { hostId: "mac", sessionId: "work" };

describe("createMobileInboxPreviewHandler", () => {
  it("forwards the preview options and uses the current language for each call", async () => {
    const result = {
      available: true, text: "Patch ready", at: "2026-12-12T00:00:00Z",
      title: "Repair retry handling", summary: "The patch is ready to review.",
      model: "claude-sonnet", progress: "3/4", summarySource: "llm",
    } as const;
    const preview = vi.fn<ActivityPreviewReader["preview"]>().mockResolvedValue(result);
    let language: Language = "en";
    const handle = createMobileInboxPreviewHandler({ activityPreview: { preview }, getLanguage: () => language });

    const request = { ...target, eventId: "turn-3", useAiSummary: true };
    await expect(handle(request)).resolves.toStrictEqual(result);
    expect(preview).toHaveBeenLastCalledWith(request, "en", undefined);

    language = "zh-CN";
    await handle({ ...target, useAiSummary: false });
    expect(preview).toHaveBeenLastCalledWith({ ...target, eventId: undefined, useAiSummary: false }, "zh-CN", undefined);
    await handle(target);
    expect(preview).toHaveBeenLastCalledWith({ ...target, eventId: undefined, useAiSummary: undefined }, "zh-CN", undefined);
    await handle({ ...target, eventId: "state:idle:123", useAiSummary: true });
    expect(preview).toHaveBeenLastCalledWith({ ...target, eventId: undefined, useAiSummary: true }, "zh-CN", undefined);
  });

  it.each([
    null, [], {}, { hostId: "mac" }, { ...target, hostId: " " }, { ...target, sessionId: 42 },
    { ...target, sessionId: "x".repeat(201) }, { ...target, eventId: null },
    { ...target, eventId: "x".repeat(65_537) }, { ...target, useAiSummary: "true" },
  ].map((input) => ({ input })))("rejects invalid requests before reading a preview ($#)", async ({ input }) => {
    const preview = vi.fn<ActivityPreviewReader["preview"]>();
    const handle = createMobileInboxPreviewHandler({ activityPreview: { preview }, getLanguage: () => "en" });

    await expect(handle(input)).rejects.toThrow("Invalid Inbox preview");
    expect(preview).not.toHaveBeenCalled();
  });

  it("redacts transcript credentials and returns only preview fields", async () => {
    const withExtraFields = {
      available: true, text: "Patch ready\nAPI key: example-secret", title: "Retry handling",
      model: "sk-example012345", secret: "internal-credential", stack: "at readRecord (private.ts:10:2)",
    } as const;
    const preview = vi.fn<ActivityPreviewReader["preview"]>().mockResolvedValue(withExtraFields);
    const handle = createMobileInboxPreviewHandler({ activityPreview: { preview }, getLanguage: () => "en" });

    const result = await handle(target);
    expect(result).toStrictEqual({
      available: true, text: `Patch ready\n${ACTIVITY_REDACTED}`, title: "Retry handling", model: ACTIVITY_REDACTED,
    });
    expect(JSON.parse(JSON.stringify(result))).toStrictEqual(result);
  });

  it("replaces returned diagnostics and thrown errors with an unavailable preview", async () => {
    const diagnostic = "private backend failure\n    at readRecord (/private/session.ts:10:2)";
    const preview = vi.fn<ActivityPreviewReader["preview"]>()
      .mockResolvedValueOnce({ available: false, reason: diagnostic })
      .mockRejectedValueOnce(new Error(diagnostic));
    const handle = createMobileInboxPreviewHandler({ activityPreview: { preview }, getLanguage: () => "zh-CN" });

    const unavailable = { available: false, reason: "读不到 Agent 的会话记录" };
    await expect(handle(target)).resolves.toStrictEqual(unavailable);
    await expect(handle(target)).resolves.toStrictEqual(unavailable);
  });

  it("redacts an opaque provider credential before transcript and metadata clipping", async () => {
    const secret = "opaque-provider-value";
    const transcript = `${"x".repeat(785)}${secret}`;
    const activityPreview = new ActivityPreviewReader(async () => ({
      available: true,
      events: [{ kind: "assistant", text: transcript, model: `${"x".repeat(70)}${secret}` }],
    }));
    const handle = createMobileInboxPreviewHandler({ activityPreview, getLanguage: () => "en", getProviderSecrets: async () => [secret] });
    const result = await handle(target);
    expect(result).toMatchObject({ available: true, text: ACTIVITY_REDACTED, model: ACTIVITY_REDACTED });
    expect(JSON.stringify(result)).not.toContain("opaque");
  });

  it("redacts percent-encoded credentials next to literal percent signs", async () => {
    const secret = "opaque/provider#value";
    const preview = vi.fn<ActivityPreviewReader["preview"]>().mockResolvedValue({
      available: true, text: `100% complete: ${encodeURIComponent(secret)}`,
    });
    const handle = createMobileInboxPreviewHandler({
      activityPreview: { preview }, getLanguage: () => "en", getProviderSecrets: async () => [secret],
    });
    await expect(handle(target)).resolves.toEqual({ available: true, text: ACTIVITY_REDACTED });
  });
});
