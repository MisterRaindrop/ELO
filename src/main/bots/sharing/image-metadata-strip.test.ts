import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import { strippedAvatar, stripJpegMetadata, stripPngMetadata, stripWebpMetadata } from "./image-metadata-strip";

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = Buffer.concat([
  SIGNATURE,
  pngChunk("IHDR", Buffer.alloc(13, 1)),
  pngChunk("tEXt", Buffer.from("Author\0Wang Wei, Shanghai office", "latin1")),
  pngChunk("eXIf", Buffer.from("GPS 31.2,121.5", "latin1")),
  pngChunk("IDAT", Buffer.from([1, 2, 3, 4])),
  pngChunk("IEND", Buffer.alloc(0)),
]);

describe("picture metadata stays home", () => {
  it("keeps only the PNG chunks that draw it", () => {
    const stripped = stripPngMetadata(png)!;
    expect(stripped.toString("latin1")).not.toContain("Wang Wei");
    expect(stripped.toString("latin1")).not.toContain("GPS");
    expect(stripped.toString("latin1")).toContain("IHDR");
    expect(stripped.toString("latin1")).toContain("IDAT");
    expect(stripPngMetadata(Buffer.from("not a png"))).toBeNull();
    // A chunk that runs past the end is not a PNG.
    expect(stripPngMetadata(png.subarray(0, png.length - 6))).toBeNull();
  });

  it("drops a JPEG's EXIF, XMP and comments and keeps what draws it", () => {
    const segment = (marker: number, data: Buffer) => { const head = Buffer.from([0xff, marker, 0, 0]); head.writeUInt16BE(data.length + 2, 2); return Buffer.concat([head, data]); };
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      segment(0xe0, Buffer.from("JFIF\0\x01\x01", "latin1")),
      segment(0xe1, Buffer.from("Exif\0\0 camera serial 12345 GPS", "latin1")),
      segment(0xfe, Buffer.from("taken at home", "latin1")),
      segment(0xdb, Buffer.alloc(65, 2)),
      segment(0xda, Buffer.alloc(10, 3)),
      Buffer.from([0x11, 0xff, 0x00, 0x22]),
      Buffer.from([0xff, 0xd9]),
    ]);
    const stripped = stripJpegMetadata(jpeg)!;
    expect(stripped.toString("latin1")).not.toContain("camera serial");
    expect(stripped.toString("latin1")).not.toContain("taken at home");
    expect(stripped.toString("latin1")).toContain("JFIF");
    expect(stripped.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));
    expect(stripped.includes(Buffer.from([0x11, 0xff, 0x00, 0x22]))).toBe(true);
    expect(stripJpegMetadata(Buffer.from([0xff, 0xd8, 0x00]))).toBeNull();
  });

  it("drops a WebP's EXIF and XMP chunks and clears their flags", () => {
    const chunk = (type: string, data: Buffer) => { const head = Buffer.alloc(8); head.write(type, 0, "latin1"); head.writeUInt32LE(data.length, 4); return Buffer.concat([head, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]); };
    const vp8x = Buffer.alloc(10);
    vp8x[0] = 0x0c;
    const body = Buffer.concat([chunk("VP8X", vp8x), chunk("VP8 ", Buffer.alloc(12, 5)), chunk("EXIF", Buffer.from("owner: someone")), chunk("XMP ", Buffer.from("<x>secret place</x>"))]);
    const head = Buffer.alloc(12);
    head.write("RIFF", 0, "latin1");
    head.writeUInt32LE(body.length + 4, 4);
    head.write("WEBP", 8, "latin1");
    const stripped = stripWebpMetadata(Buffer.concat([head, body]))!;
    expect(stripped.toString("latin1")).not.toContain("someone");
    expect(stripped.toString("latin1")).not.toContain("secret place");
    expect(stripped.readUInt32LE(4)).toBe(stripped.length - 8);
    expect(stripped[20] & 0x0c).toBe(0);
  });

  it("reads a data URL picture as its stripped bytes", () => {
    const avatar = strippedAvatar(`data:image/png;base64,${png.toString("base64")}`)!;
    expect(avatar.type).toBe("png");
    expect(avatar.bytes.toString("latin1")).not.toContain("Wang Wei");
    expect(strippedAvatar("data:image/gif;base64,AAAA")).toBeNull();
  });
});
