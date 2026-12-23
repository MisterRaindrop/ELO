import type { MessageAttachment } from "../../../shared/bot-contracts";
import type { Language, TaskRecord } from "../../../shared/contracts";
import { activeLanguage } from "../locale";
import { taskGoal } from "./AssignToBotDialog";

/**
 * Task content for an attachment, never longer than `limit`: one task is
 * given in full when it fits; for several, every title is listed first (so
 * none is lost; only a list too long for half the limit is cut), then
 * details fill the remaining room in order. Whenever a detail is cut or
 * left out, the text says so.
 */
export function boundedTaskContext(tasks: readonly TaskRecord[], limit = 16_000, language?: Language): string | undefined {
  if (tasks.length === 0) return undefined;
  const lang = activeLanguage(language);
  const en = lang === "en";
  const cut = (text: string, room: number): string => {
    const marker = en ? "… (truncated)" : "…（已截断）";
    if (text.length <= room) return text;
    return room <= marker.length ? text.slice(0, Math.max(0, room)) : `${text.slice(0, room - marker.length)}${marker}`;
  };
  if (tasks.length === 1) return cut(taskGoal(tasks[0], lang), limit);
  const omitted = en ? "… (remaining task details omitted for length)" : "…（其余任务的详情太长，已省略）";
  const list = en
    ? `${tasks.length} tasks total:\n${tasks.map((task) => `- ${task.title}`).join("\n")}`
    : `共 ${tasks.length} 个任务：\n${tasks.map((task) => `- ${task.title}`).join("\n")}`;
  // Everything fits: send it as is, with no room held back for notes. Stops at the first overflow.
  const details: string[] = [];
  let total = list.length;
  for (const task of tasks) {
    const detail = taskGoal(task, lang);
    total += detail.length + 2;
    if (total > limit) break;
    details.push(detail);
  }
  if (total <= limit) return [list, ...details].join("\n\n");
  const titles = list.length <= limit - omitted.length - 2 ? list : cut(list, Math.floor(limit / 2));
  const parts = [titles];
  // Room for details, keeping space for the "omitted" note.
  let room = limit - titles.length - omitted.length - 2;
  for (const [index, task] of tasks.entries()) {
    const full = taskGoal(task, lang);
    const rest = room - 2;
    if (full.length <= rest) {
      parts.push(full);
      room = rest - full.length;
      continue;
    }
    // Not everything fits: keep a meaningful part of this one, then say the rest was left out.
    if (rest >= 80) parts.push(cut(full, rest));
    if (index < tasks.length - 1 || rest < 80) parts.push(omitted);
    break;
  }
  return parts.join("\n\n");
}

/**
 * The text of a local file for an attachment, at most `limit` characters, or
 * undefined when it is not UTF-8 text (images, PDFs, archives...). Only the
 * part that can be used is read, so a huge log costs no more than a small one.
 */
export async function readTextFile(file: Blob, limit: number, language?: Language): Promise<string | undefined> {
  if (BINARY_TYPES.test(file.type)) return undefined;
  // UTF-8 needs at most 4 bytes per character.
  const bytes = new Uint8Array(await readBytes(file.slice(0, limit * 4), language));
  if (bytes.includes(0) || BINARY_SIGNATURES.some((signature) => signature.every((byte, index) => bytes[index] === byte))) return undefined;
  let text: string;
  try {
    // stream: a character cut at the end of the slice is not an error.
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: bytes.length < file.size });
  } catch {
    return undefined;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  // Text has few control characters besides tabs, line breaks and terminal colours.
  const controls = text.match(/[\u0001-\u0008\u000e-\u001a\u001c-\u001f\u007f]/gu)?.length ?? 0;
  if (controls > Math.max(8, text.length * 0.01)) return undefined;
  if (bytes.length >= file.size && text.length <= limit) return text;
  return clipFileText(text, limit, true, language);
}

/** File text cut to `limit`, saying so when anything was left out. */
export function clipFileText(text: string, limit: number, cut = text.length > limit, language?: Language): string {
  if (!cut) return text;
  const marker = activeLanguage(language) === "en" ? "\n… (file too long; remaining content truncated)" : "\n…（文件太长，后面的内容已截断）";
  if (text.endsWith(marker) && text.length <= limit) return text;
  const body = text.endsWith(marker) ? text.slice(0, -marker.length) : text;
  return `${body.slice(0, Math.max(0, limit - marker.length))}${marker}`;
}

/** What one message can still take: Core accepts 50 attachments; the composer keeps their content within 16,000. */
export function attachmentRoom(items: readonly MessageAttachment[]): { room: number; slots: number } {
  return {
    room: 16_000 - items.reduce((total, item) => total + (item.context?.length ?? 0), 0),
    slots: 50 - items.length,
  };
}

/**
 * Types that are never text. Only unambiguous ones: `video/mp2t` is also TypeScript's `.ts`,
 * `application/octet-stream` means "unknown"; those are judged by their content.
 */
const BINARY_TYPES = /^(?:image|audio|font)\/|^application\/(?:pdf|zip|gzip|x-tar|x-7z-compressed|msword|x-bzip2?|x-xz|vnd\.openxmlformats|vnd\.ms-)/u;
const BINARY_SIGNATURES: readonly number[][] = [
  [0x25, 0x50, 0x44, 0x46, 0x2d], // %PDF-
  [0x50, 0x4b, 0x03, 0x04], // zip, docx, xlsx, jar
  [0x1f, 0x8b], // gzip
  [0x89, 0x50, 0x4e, 0x47], // png
  [0x47, 0x49, 0x46, 0x38], // gif
  [0xff, 0xd8, 0xff], // jpeg
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0xcf, 0xfa, 0xed, 0xfe], // Mach-O
  [0x42, 0x5a, 0x68], // bzip2
  [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66], // SQLite format
];

function readBytes(blob: Blob, language?: Language): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error(activeLanguage(language) === "en" ? "Failed to read file" : "读取文件失败"));
    reader.readAsArrayBuffer(blob);
  });
}
