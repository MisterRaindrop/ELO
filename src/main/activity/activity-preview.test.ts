import { describe, expect, it, vi } from "vitest";
import {
  ActivityPreviewReader, extractActivitySummary, extractActivityTitle, latestAssistantText, sanitizeNativeAgentTitle,
} from "./activity-preview";

const path = "/home/example/.moshi/attachments/batch/secret.pdf";
const block = `<elo_attachments>\n- secret.pdf (document): ${path}\n  contents: private-report\n</elo_attachments>`;
describe("attachment-free activity previews", () => {
  it("uses a redacted host summary without a transcript only for an AI preview of the same event", async () => {
    const summarize = vi.fn();
    const cachedHostSummary = vi.fn(async ({ eventId }) => eventId === "done"
      ? { title: "Task", summary: "Wrote fixture", progress: "1/1" } : undefined);
    const reader = new ActivityPreviewReader(async () => ({ available: false }), { aiSummary: { summarize, cachedHostSummary } });
    const input = { hostId: "h", sessionId: "s", eventId: "done" };
    await expect(reader.preview(input)).resolves.toMatchObject({ available: false });
    expect(cachedHostSummary).not.toHaveBeenCalled();
    await expect(reader.preview({ ...input, useAiSummary: true }, "en", (s) => s.replace("fixture", "…"))).resolves.toEqual({
      available: true, text: "", summarySource: "llm", title: "Task", summary: "Wrote …", progress: "1/1",
    });
    await expect(reader.preview({ ...input, eventId: "another", useAiSummary: true })).resolves.toMatchObject({ available: false });
    expect(summarize).not.toHaveBeenCalled();
  });

  it("removes multiline blocks before choosing a title or clipping an assistant reply", () => {
    expect(extractActivityTitle([{ kind: "user", text: block }, { kind: "user", text: "检查日志" }])).toBe("检查日志");
    expect(extractActivityTitle([{ kind: "user", text: block }])).toBeUndefined();
    expect(sanitizeNativeAgentTitle(`分析日志 ${block}`)).toBe("分析日志");
    expect(extractActivitySummary(`**已完成** ${block} ${path}`)).toBe("已完成");
    expect(latestAssistantText([{ kind: "assistant", text: `${block} 已处理 ${path}` }])).toEqual({ text: "已处理" });
  });

  it("does not leak the staged path into the enrichment request", async () => {
    const summarize = vi.fn().mockResolvedValue(undefined);
    const reader = new ActivityPreviewReader(async () => ({
      available: true, headEvents: [{ kind: "user", text: `解析文件\n${block}` }],
      events: [{ kind: "assistant", text: `文件已解析 ${path}` }],
    }), { aiSummary: { summarize } });
    expect(await reader.preview({ hostId: "h", sessionId: "s", useAiSummary: true })).toMatchObject({ title: "解析文件", text: "文件已解析" });
    expect(summarize).toHaveBeenCalledOnce();
    expect(JSON.stringify(summarize.mock.calls)).not.toMatch(/secret.pdf|private-report|elo_attachments/u);
  });
});
