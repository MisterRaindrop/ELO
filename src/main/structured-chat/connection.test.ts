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
