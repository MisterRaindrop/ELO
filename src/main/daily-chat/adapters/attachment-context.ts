import { constants, type Stats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { classifyAttachment, formatAttachmentSize, type ChatAttachmentPayload } from "../../../shared/attachments";
import type { DailyChatAdapterTurn } from "../../../shared/daily-chat";

const FILE_BYTES = 64 * 1024;
const TEXT_BYTES = 160 * 1024;
const MAX_DEPTH = 4;
const MAX_ENTRIES = 150;
// Budget the encoded data on the wire, including existing images. Leave room for text and JSON.
const INLINE_BYTES = 18 * 1024 * 1024;
export type InlineMediaPart = { inlineData: { mimeType: string; data: string } };

interface Budget {
  text: number;
  entries: number;
  inline: number;
  signal?: AbortSignal;
}

function escapeName(name: string): string {
  return name.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/[\r\n]/gu, " ");
}

/** No file paths, previews, or disk access when replaying prior exchanges. */
export function formatAttachmentHistorySummary(items?: readonly ChatAttachmentPayload[]): string {
  if (!items?.length) return "";
  return `[Attachments: ${items.map((item) => `${item.name.slice(0, 120)} (${item.kind}, ${formatAttachmentSize(item.sizeBytes)})`).join(", ")}]`;
}

function metadata(item: ChatAttachmentPayload, note: string): string {
  const duration = item.durationMs === undefined ? "" : ` durationMs="${item.durationMs}"`;
  return `<attachment name="${escapeName(item.name)}" kind="${item.kind}" mimeType="${escapeName(item.mimeType ?? "application/octet-stream")}" size="${item.sizeBytes}"${duration}>${note}</attachment>`;
}

async function readBounded(path: string, info: Stats, limit: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const actual = await file.stat();
    if (!actual.isFile() || actual.dev !== info.dev || actual.ino !== info.ino || actual.size !== info.size) {
      throw new Error("Attachment changed");
    }
    const data = Buffer.alloc(Math.min(actual.size, limit));
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw new Error("Attachment changed");
      offset += bytesRead;
    }
    return data;
  } finally {
    await file.close();
  }
}

async function excerpt(path: string, name: string, info: Stats, budget: Budget): Promise<string | undefined> {
  const data = await readBounded(path, info, Math.min(FILE_BYTES, budget.text));
  if (data.includes(0)) return;
  const truncated = info.size > data.length;
  let text: string;
  try {
    // Leave an incomplete trailing UTF-8 sequence out of a truncated excerpt.
    text = new TextDecoder("utf-8", { fatal: true }).decode(data, { stream: truncated });
  } catch {
    return;
  }
  budget.text -= data.length;
  const body = text.replace(/<\/attached_(file|folder)>/giu, "&lt;/attached_$1>");
  return `<attached_file name="${escapeName(name)}" size="${info.size}">\n${body}${truncated ? "\n[truncated]" : ""}\n</attached_file>`;
}

async function folderContext(item: ChatAttachmentPayload, path: string, budget: Budget): Promise<string> {
  const tree: string[] = [];
  const files: Array<{ path: string; name: string; info: Stats }> = [];
  let truncated = false;
  async function walk(directory: string, relative: string, depth: number): Promise<void> {
    if (await realpath(directory) !== directory) throw new Error("Directory changed");
    for await (const entry of await opendir(directory)) {
      budget.signal?.throwIfAborted();
      if (!budget.entries || !budget.text) {
        truncated = true;
        break;
      }
      budget.entries--;
      if (entry.name === ".git" || entry.name === "node_modules" || entry.isSymbolicLink()) continue;
      const child = join(directory, entry.name);
      const name = relative + entry.name;
      try {
        const info = await lstat(child);
        if ((!info.isDirectory() && !info.isFile()) || await realpath(child) !== child) continue;
        const line = `${"  ".repeat(depth - 1)}${escapeName(entry.name)}${info.isDirectory() ? "/" : ""}`;
        const bytes = Buffer.byteLength(line) + 1;
        if (bytes > budget.text) {
          truncated = true;
          break;
        }
        budget.text -= bytes;
        tree.push(line);
        if (info.isDirectory()) {
          if (depth < MAX_DEPTH) await walk(child, name + "/", depth + 1);
          else truncated = true;
        } else if (info.size <= FILE_BYTES && budget.text) {
          const { kind, category } = classifyAttachment(entry.name, false);
          if (kind === "image" || kind === "video" || kind === "audio" || category === "pdf") continue;
          files.push({ path: child, name, info });
        }
      } catch {
        budget.signal?.throwIfAborted();
        truncated = true;
      }
    }
  }
  // Reserve space for the directory tree before any one file can consume the text budget.
  await walk(path, "", 1);
  const excerpts: string[] = [];
  for (const file of files) {
    budget.signal?.throwIfAborted();
    if (!budget.text) {
      excerpts.push("[additional file excerpts omitted: text budget exhausted]");
      break;
    }
    try {
      const text = await excerpt(file.path, file.name, file.info, budget);
      if (text) excerpts.push(text);
    } catch {
      truncated = true;
    }
  }
  const body = [...tree, ...(truncated ? ["[listing truncated or unreadable entries skipped]"] : []), ...excerpts].join("\n");
  return `<attached_folder name="${escapeName(item.name)}" entries="${tree.length}">\n${body}\n</attached_folder>`;
}

async function materialize(item: ChatAttachmentPayload, budget: Budget, gemini: boolean, parts: InlineMediaPart[]): Promise<string> {
  const raw = item.hostPath;
  if (!isAbsolute(raw) || !basename(raw) || resolve(raw) !== raw) throw new Error("Invalid attachment path");
  const info = await lstat(raw);
  if (info.isSymbolicLink()) throw new Error("Symbolic link");
  // O_NOFOLLOW only guards the final component. Reject links in parent directories too,
  // allowing the standard macOS aliases used for temporary files and clipboard staging.
  const path = await realpath(raw);
  const expected = process.platform === "darwin" && /^\/(?:tmp|var|etc)\//u.test(raw) ? "/private" + raw : raw;
  if (path.normalize() !== expected.normalize()) throw new Error("Indirect attachment path");
  if (info.isDirectory() && item.kind === "folder") return folderContext(item, path, budget);
  if (!info.isFile() || item.kind === "folder") throw new Error("Not a regular file");
  const pdf = item.category === "pdf" || item.mimeType === "application/pdf";
  if (pdf || item.kind === "video" || item.kind === "audio") {
    const mimeType = pdf ? "application/pdf" : item.mimeType?.startsWith(`${item.kind}/`)
      ? item.mimeType : classifyAttachment(item.name, false).mimeType;
    const media = { ...item, mimeType, sizeBytes: info.size };
    if (!gemini || !/^(?:video\/|audio\/|application\/pdf$)/u.test(mimeType)) {
      return metadata(media, "Metadata only. This provider cannot directly ingest this binary media.");
    }
    const encodedSize = Math.ceil(info.size / 3) * 4;
    if (encodedSize > budget.inline) {
      return metadata(media, "Exceeds the inline API size limit. Use Antigravity, Claude or Codex for large local media.");
    }
    if (!info.size) return metadata(media, "Empty file.");
    const data = await readBounded(path, info, info.size);
    budget.inline -= encodedSize;
    parts.push({ inlineData: { mimeType, data: data.toString("base64") } });
    return metadata(media, "Included inline.");
  }
  if (!budget.text) return metadata(item, "Text budget exhausted.");
  return await excerpt(path, item.name, info, budget) ?? metadata(item, "Metadata only. Binary file content omitted.");
}

export async function materializeAttachmentContext(
  turn: Pick<DailyChatAdapterTurn, "text" | "attachments" | "images">, gemini = false, signal?: AbortSignal,
): Promise<{ text: string; inlineMediaParts: InlineMediaPart[] }> {
  const budget: Budget = {
    text: TEXT_BYTES, entries: MAX_ENTRIES, signal,
    inline: INLINE_BYTES - (turn.images ?? []).reduce((total, image) => total + image.data.length, 0),
  };
  const inlineMediaParts: InlineMediaPart[] = [];
  const chunks = [turn.text];
  let images = turn.images?.length ?? 0;
  for (const item of turn.attachments ?? []) {
    signal?.throwIfAborted();
    if (item.kind === "image") {
      if (images > 0) images--;
      else chunks.push(metadata(item, "No inline image supplied."));
      continue;
    }
    try {
      chunks.push(await materialize(item, budget, gemini, inlineMediaParts));
    } catch {
      signal?.throwIfAborted();
      chunks.push(metadata(item, "Unavailable. The file was moved, unreadable, or a symbolic link."));
    }
  }
  return { text: chunks.filter(Boolean).join("\n\n"), inlineMediaParts };
}
