import { describe, expect, it } from "vitest";
import {
  attachmentChannels, attachmentInvokeChannels, classifyAttachment, formatAttachmentsContextBlock,
  stripAttachmentContextBlock, type ChatAttachmentPayload,
} from "./attachments";
import { summarizeInitialPrompt } from "./worktrees";

describe("desktop attachment contract", () => {
  it("keeps classification and invoke/event channels distinct", () => {
    expect(attachmentInvokeChannels).toHaveLength(7);
    expect(attachmentInvokeChannels).not.toContain(attachmentChannels.progress);
    for (const [ext, category] of [["JPG", "image"], ["heic", "image"], ["mp4", "video"], ["wav", "audio"],
      ["pdf", "pdf"], ["zip", "archive"], ["tsx", "code"], ["xlsx", "spreadsheet"], ["woff", "font"]]) {
      expect(classifyAttachment(`sample.${ext}`, false).category).toBe(category);
    }
    expect(classifyAttachment("album.jpg", true).kind).toBe("folder");
  });

  it("limits folder samples, keeps paths intact on the wire and excludes them from titles", () => {
    const folder: ChatAttachmentPayload = {
      id: "f", kind: "folder", category: "folder", sizeBytes: 2048, name: "My docs", entryCount: 30,
      sampleEntries: Array.from({ length: 16 }, (_, i) => String(i)), hostPath: "/home/me/.moshi/attachments/b/My docs",
    };
    const block = formatAttachmentsContextBlock([folder]);
    expect(block).toContain("My docs (folder, 30 items, 2.0 KB): /home/me/.moshi/attachments/b/My docs");
    expect(block).toContain("10, 11, ...");
    expect(block).not.toContain("11, 12");
    expect(formatAttachmentsContextBlock([])).toBe("");
    expect(stripAttachmentContextBlock(`${block} 检查日志 ${block}`).trim()).toBe("检查日志");
    expect(summarizeInitialPrompt(`${block}\n检查日志`)).toBe("检查日志");
  });
});
