import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyAttachment, type ChatAttachmentPayload } from "../../../shared/attachments";
import { formatAttachmentHistorySummary, materializeAttachmentContext } from "./attachment-context";

let root: string;

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "daily-files-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function item(name: string, folder = false): ChatAttachmentPayload {
  return { id: name, name, hostPath: join(root, name), sizeBytes: 0, ...classifyAttachment(name, folder) };
}

async function file(name: string, content: string | Buffer): Promise<ChatAttachmentPayload> {
  const entry = item(name);
  await writeFile(entry.hostPath, content);
  return { ...entry, sizeBytes: Buffer.byteLength(content) };
}

describe("Daily attachment context", () => {
  it("includes UTF-8 documents, code, JSON, CSV and arbitrary text, escaping names and omitting binary data", async () => {
    const attachments = await Promise.all([
      file('a"&.md', "# Title"), file("app.ts", "const x = 3;"), file("data.json", '{"n":5}'), file("table.csv", "a,b"),
      file("unknown", "hello 世界"), file("binary.docx", "hidden\0payload"), file("bad", Buffer.from([255, 254])),
    ]);
    const { text, inlineMediaParts } = await materializeAttachmentContext({ text: "Question", attachments }, true);
    expect(text).toContain('Question\n\n<attached_file name="a&quot;&amp;.md" size="7">\n# Title\n</attached_file>');
    for (const content of ["const x = 3;", '{"n":5}', "a,b", "hello 世界"]) expect(text).toContain(content);
    expect(text.match(/Binary file content omitted/gu)).toHaveLength(2);
    expect(text).not.toContain("hidden");
    expect(text).not.toContain(root);
    expect(inlineMediaParts).toEqual([]);
  });

  it("bounds reads by bytes per file and turn, without corrupting split UTF-8", async () => {
    const attachments = await Promise.all(["a", "b", "c", "d"].map((name) => file(name, "x".repeat(65535) + "界")));
    const { text } = await materializeAttachmentContext({ text: "", attachments });
    expect(text.match(/x{2,}/gu)?.map((part) => part.length)).toEqual([65535, 65535, 32768]);
    expect(text).not.toContain("�");
    expect(text.match(/\[truncated\]/gu)).toHaveLength(3);
    expect(text).toContain("Text budget exhausted");
  });

  it("walks four levels, omits symlinks, dependencies and oversized or binary excerpts", async () => {
    const folder = item("src", true);
    for (const dir of [".git", "node_modules", "sub/sub/sub/sub"]) {
      await mkdir(join(folder.hostPath, dir), { recursive: true });
      await writeFile(join(folder.hostPath, dir, "private.txt"), "hidden");
    }
    const outside = await file("secret.txt", "hidden");
    await symlink(outside.hostPath, join(folder.hostPath, "link"));
    await writeFile(join(folder.hostPath, "sub/app.ts"), "const hello = 1;");
    await writeFile(join(folder.hostPath, "raw"), "hidden\0");
    await writeFile(join(folder.hostPath, "big"), "hidden".repeat(12000));
    const { text } = await materializeAttachmentContext({ text: "", attachments: [folder] });
    expect(text).toContain('<attached_folder name="src" entries="7">');
    expect(text).toContain("  app.ts");
    expect(text).toContain('<attached_file name="sub/app.ts"');
    expect(text).toContain("const hello = 1;");
    expect(text).toContain("listing truncated");
    expect(text).not.toMatch(/hidden|private\.txt|node_modules|\.git|link/u);
  });

  it("caps directory traversal at 150 entries and shares the text limit across files and folders", async () => {
    const folder = item("many", true);
    await mkdir(folder.hostPath);
    await Promise.all(Array.from({ length: 155 }, (_, i) => mkdir(join(folder.hostPath, String(i)))));
    const listing = await materializeAttachmentContext({ text: "", attachments: [folder] });
    expect(listing.text).toContain('entries="150"');
    expect(listing.text).toContain("listing truncated");
    const source = item("source", true);
    await mkdir(source.hostPath);
    await writeFile(join(source.hostPath, "main.txt"), "z".repeat(64 * 1024));
    const a = await file("a.txt", "a".repeat(64 * 1024));
    const { text } = await materializeAttachmentContext({ text: "", attachments: [a, a, source] });
    expect(text).toContain("z".repeat(31 * 1024));
    expect(text).not.toContain("z".repeat(32 * 1024));
    expect(text).toContain("[truncated]");
  });

  it("preserves the directory listing when the excerpts exhaust the shared text budget", async () => {
    const folder = item("sources", true);
    await mkdir(folder.hostPath);
    const names = Array.from({ length: 6 }, (_, index) => `source-${index}.ts`);
    await Promise.all(names.map((name) => writeFile(join(folder.hostPath, name), "x".repeat(48 * 1024))));
    const { text } = await materializeAttachmentContext({ text: "", attachments: [folder] });
    expect(text).toContain('entries="6"');
    for (const name of names) expect(text.split("<attached_file")[0]).toContain(name);
    expect(text).toContain("[truncated]");
    expect(text).toContain("additional file excerpts omitted");
  });

  it("rejects invalid, stale, symlink and mismatched paths independently and respects cancellation", async () => {
    const safe = await file("ok.txt", "visible");
    const other = await file("other", "hidden");
    await symlink(other.hostPath, join(root, "link"));
    await symlink(root, join(root, "loop"));
    const attachments = [
      item("missing"), item("link"), item("loop", true), item("loop/other"), { ...other, hostPath: "relative" }, item("other", true), safe,
    ];
    const { text } = await materializeAttachmentContext({ text: "", attachments });
    expect(text.match(/Unavailable/gu)).toHaveLength(6);
    expect(text).not.toContain("hidden");
    expect(text).toContain("visible");
    await expect(materializeAttachmentContext({ text: "", attachments }, false, AbortSignal.abort())).rejects.toThrow();
  });

  it("inlines only current Gemini video, audio and PDF data and leaves unsupported providers with metadata", async () => {
    const attachments = await Promise.all(["a.mp4", "b.mp3", "c.pdf"].map((name) => file(name, "raw:" + name)));
    const { inlineMediaParts } = await materializeAttachmentContext({ text: "", attachments }, true);
    expect(inlineMediaParts).toEqual(attachments.map(({ name, mimeType }) => ({
      inlineData: { mimeType, data: Buffer.from("raw:" + name).toString("base64") },
    })));
    const fallback = await materializeAttachmentContext({ text: "", attachments });
    expect(fallback.inlineMediaParts).toEqual([]);
    expect(fallback.text.match(/Metadata only/gu)).toHaveLength(3);
    expect(fallback.text).not.toContain("raw:");
  });

  it("resolves video and audio MIME types even when macOS returns a generic file type", async () => {
    const attachments = await Promise.all(["clip.mpg", "memo.aiff", "track.mp3"].map(async (name) => ({
      ...await file(name, "content"), mimeType: "application/octet-stream",
    })));
    const { inlineMediaParts } = await materializeAttachmentContext({ text: "", attachments }, true);
    expect(inlineMediaParts.map(({ inlineData }) => inlineData.mimeType)).toEqual(["video/mpeg", "audio/aiff", "audio/mpeg"]);
  });

  it("uses actual sizes and a cumulative encoded media budget, falling back with duration and provider guidance", async () => {
    const video = { ...await file("a.mov", ""), durationMs: 9999 };
    await truncate(video.hostPath, 19 * 1024 * 1024);
    const audio = await file("a.wav", "hello");
    const images = [{ name: "a.png", mimeType: "image/png", data: "a".repeat(18 * 1024 * 1024 - 8) }];
    const { text, inlineMediaParts } = await materializeAttachmentContext({ text: "", images, attachments: [video, audio, audio] }, true);
    expect(text).toContain('name="a.mov" kind="video" mimeType="video/quicktime" size="19922944" durationMs="9999"');
    expect(text.match(/inline API size limit/gu)).toHaveLength(2);
    expect(text).toContain("Antigravity, Claude or Codex");
    expect(inlineMediaParts).toHaveLength(1);
  });

  it("never rereads images or replays paths, samples or previews as history", async () => {
    const image = { ...item("gone.png"), thumbnailDataUrl: "data:image/png;base64,secret" };
    const images = [{ name: image.name, mimeType: "image/png", data: "AA==" }];
    expect((await materializeAttachmentContext({ text: "prompt", attachments: [image], images }, true)).text).toBe("prompt");
    expect((await materializeAttachmentContext({ text: "", attachments: [image] })).text).toContain("No inline image");
    const summary = formatAttachmentHistorySummary([image, { ...item("folder", true), sampleEntries: ["secret"] }]);
    expect(summary).toContain("gone.png");
    expect(summary).toContain("folder");
    expect(summary).not.toContain("secret");
    expect(summary).not.toContain(root);
    expect(formatAttachmentHistorySummary()).toBe("");
  });
});
