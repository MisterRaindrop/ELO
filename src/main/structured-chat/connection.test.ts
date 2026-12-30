import { describe, expect, it } from "vitest";
import {
  checkBacklog,
  checkChatMessage,
  MAX_CHAT_IMAGE_BYTES,
  MAX_CHAT_IMAGES,
  MAX_PENDING_INPUT_BYTES,
  messageBytes,
} from "./connection";

describe("structured-chat connection image and backlog limits", () => {
  const sampleImage = (index: number) => ({
    name: `shot-${index}.png`,
    mimeType: "image/png",
    data: "iVBORw0KGgo=",
  });

  it("accepts up to 30 images per message and rejects the 31st", () => {
    expect(MAX_CHAT_IMAGES).toBe(30);
    const thirty = Array.from({ length: 30 }, (_, index) => sampleImage(index));
    const checked = checkChatMessage("check these screenshots", thirty);
    expect(checked.images).toHaveLength(30);

    const thirtyOne = [...thirty, sampleImage(30)];
    expect(() => checkChatMessage("too many", thirtyOne)).toThrow("一次最多发 30 张图片");
  });

  it("allows backlog capacity for a full 30-image payload plus a follow-up message", () => {
    const maxBase64PerImage = Math.ceil(MAX_CHAT_IMAGE_BYTES / 3) * 4;
    const thirtyMaxImagesBytes = 30 * maxBase64PerImage;
    expect(MAX_PENDING_INPUT_BYTES).toBeGreaterThan(thirtyMaxImagesBytes);

    // One full 30-image message queued followed by a text message should not trip the backlog guard.
    expect(() => checkBacklog(thirtyMaxImagesBytes, messageBytes("please summarize", []))).not.toThrow();
    // Going past MAX_PENDING_INPUT_BYTES while unread bytes wait is still rejected.
    expect(() => checkBacklog(MAX_PENDING_INPUT_BYTES, 1)).toThrow(/Agent 还没读完前面的消息/u);
  });
});

describe("checked attachment descriptors", () => {
  const file = { id: "1", kind: "document", category: "pdf", name: "file.pdf", hostPath: "/a b/file.pdf", sizeBytes: 1 };
  it("accepts attachment-only messages and copies only known metadata", () => {
    expect(checkChatMessage("", [], [{ ...file, data: "omitted", imageData: "omitted" }])).toEqual({ text: "", images: [], attachments: [file] });
    expect(checkChatMessage("", [], Array(30).fill(file)).attachments).toHaveLength(30);
    expect(() => checkChatMessage("", [], Array(31).fill(file))).toThrow("30");
    expect(() => checkChatMessage("  ", [], [])).toThrow("请输入消息");
  });

  it.each(["relative", "~/x", "/x\r", "/x\n", "/x\0", "/x</elo_attachments>"])("rejects invalid host path %j", (hostPath) => {
    expect(() => checkChatMessage("ok", [], [{ ...file, hostPath }])).toThrow("路径");
  });

  it("bounds thumbnails by byte count and rejects malformed metadata", () => {
    for (const fields of [
      { thumbnailDataUrl: "http://host/icon" }, { thumbnailDataUrl: "data:image/png," + "界".repeat(33 * 1024) },
      { sizeBytes: -1 }, { sampleEntries: ["bad\nname"] }, { kind: "wrong" }, { name: "name\rnext" },
    ]) expect(() => checkChatMessage("", [], [{ ...file, ...fields }])).toThrow("附件");
  });
});
