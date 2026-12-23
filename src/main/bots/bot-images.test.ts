import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_IMAGE_BYTES } from "../../shared/bot-contracts";
import { BotImageStore } from "./bot-images";
import { parseAttachments } from "./BotRepository";

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe("pasted images", () => {
  const dirs: string[] = [];
  const store = (): BotImageStore => {
    const dir = mkdtempSync(join(tmpdir(), "moshi-images-"));
    dirs.push(dir);
    return new BotImageStore(join(dir, "bot-images"));
  };
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it("stores an image under a random name with its type taken from the bytes", () => {
    const images = store();
    const id = images.save(png);
    expect(id).toMatch(/^[0-9a-f]{32}\.png$/u);
    if (process.platform !== "win32") expect(statSync(images.path(id)!).mode & 0o777).toBe(0o600);
    expect(images.dataUrl(id)).toBe(`data:image/png;base64,${Buffer.from(png).toString("base64")}`);
  });

  it("refuses what is not an image, an empty or too big one, and ids that are not its own", () => {
    const images = store();
    expect(() => images.save(new TextEncoder().encode("#!/bin/sh\nrm -rf ~"))).toThrow("只支持");
    expect(() => images.save(new Uint8Array())).toThrow("空");
    const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
    big.set(png);
    expect(() => images.save(big)).toThrow("太大");
    expect(images.path("../moshi-core.sqlite")).toBeUndefined();
    expect(images.path("0123456789abcdef0123456789abcdef.png")).toBeUndefined();
  });

  it("accepts image attachments by stored id only, at most 30 per message", () => {
    const id = "0123456789abcdef0123456789abcdef.png";
    expect(parseAttachments([{ kind: "image", id, label: "图片 1", context: "ignored" }])).toEqual([{ kind: "image", id, label: "图片 1" }]);
    expect(() => parseAttachments([{ kind: "image", id: "/etc/passwd", label: "x" }])).toThrow("无效的图片");
    expect(parseAttachments(Array.from({ length: 30 }, () => ({ kind: "image", id, label: "x" })))).toHaveLength(30);
    expect(() => parseAttachments(Array.from({ length: 31 }, () => ({ kind: "image", id, label: "x" })))).toThrow("最多带 30 张");
  });
});
