import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IMAGE_ATTACHMENT_ID, MAX_IMAGE_BYTES } from "../../shared/bot-contracts";

const types: Array<{ ext: string; mime: string; magic: (bytes: Uint8Array) => boolean }> = [
  { ext: "png", mime: "image/png", magic: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { ext: "jpg", mime: "image/jpeg", magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: "gif", mime: "image/gif", magic: (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 },
  { ext: "webp", mime: "image/webp", magic: (b) => b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50 },
];

/**
 * Images pasted into Bot chats, kept as files under Moshi's data directory: the message stores only
 * the id, the Bot's brain and the Agents get the file. The type comes from the bytes, never the renderer.
 */
export class BotImageStore {
  constructor(private readonly directory: string) {}

  save(bytes: Uint8Array): string {
    if (bytes.byteLength === 0) throw new Error("图片是空的");
    if (bytes.byteLength > MAX_IMAGE_BYTES) throw new Error(`图片太大（超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB），请压缩后再贴`);
    const type = types.find((candidate) => candidate.magic(bytes));
    if (!type) throw new Error("只支持 PNG、JPEG、GIF 和 WebP 图片");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const id = `${randomBytes(16).toString("hex")}.${type.ext}`;
    writeFileSync(join(this.directory, id), bytes, { mode: 0o600 });
    return id;
  }

  /** The file of a stored image; undefined for an id that is not one, or a file that is gone. */
  path(id: string): string | undefined {
    if (!IMAGE_ATTACHMENT_ID.test(id)) return undefined;
    const path = join(this.directory, id);
    return existsSync(path) ? path : undefined;
  }

  mime(id: string): string {
    return types.find((type) => id.endsWith(`.${type.ext}`))?.mime ?? "application/octet-stream";
  }

  dataUrl(id: string): string | undefined {
    const path = this.path(id);
    return path ? `data:${this.mime(id)};base64,${readFileSync(path).toString("base64")}` : undefined;
  }
}
