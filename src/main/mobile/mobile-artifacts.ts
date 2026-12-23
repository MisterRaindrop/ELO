import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { writeMobileFile } from "./mobile-persistence";
import type { AgentChatEvent } from "./mobile-session-chat";

export interface ArtifactItem {
  id: string;
  kind: "markdown" | "mermaid" | "code" | "file";
  title: string;
  subtitle: string;
  content: string;
  language?: string;
  filePath?: string;
  messageId?: string;
  createdAt?: number;
}

export interface ProjectNote {
  id: string;
  projectPath: string;
  title: string;
  content: string;
  tags: string[];
  sourceSessionId?: string;
  createdAt: number;
  updatedAt: number;
}

type TranscriptEntry = Pick<AgentChatEvent, "id" | "kind" | "text" | "name" | "callID" | "failed"> & { at?: string };
interface MobileArtifactsOptions {
  readSessionTranscript: (sessionId: string) => Promise<{ entries?: TranscriptEntry[] } | undefined>;
  dataDirectory: string;
  now?: () => number;
}

const MAX_ARTIFACTS = 40;
const MAX_ARTIFACT_BYTES = 32 * 1024;
const MAX_NOTES = 200;
const MAX_NOTE_BYTES = 65_536;
// A bridge restart may replace the command handlers while a previous write is still running.
const noteWrites = new Map<string, Promise<unknown>>();

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function request(value: unknown) {
  const input = record(value);
  if (!input) throw new Error("Invalid artifacts or notes request.");
  return input;
}

function validText(value: unknown, field: string) {
  if (typeof value !== "string" || value.includes("\0")) throw new Error(`Invalid ${field}.`);
  return value;
}

function requiredText(value: unknown, field: string) {
  const text = validText(value, field);
  if (!text.trim()) throw new Error(`Invalid ${field}.`);
  return text;
}

function optionalText(value: unknown, field: string) {
  return value === undefined ? undefined : requiredText(value, field);
}

function noteFields(input: Record<string, unknown>) {
  const projectPath = requiredText(input.projectPath, "project path");
  const title = requiredText(input.title, "note title");
  if (Array.from(title).length > 160) throw new Error("Note title must be 1–160 characters.");
  const content = validText(input.content, "note content");
  if (!content.length || Buffer.byteLength(content) > MAX_NOTE_BYTES) throw new Error("Note content must be 1–65536 bytes.");
  const rawTags = input.tags === undefined ? [] : input.tags;
  if (!Array.isArray(rawTags) || rawTags.length > 8) throw new Error("A note can have up to 8 tags.");
  const tags = Array.from(rawTags, (value) => {
    const tag = validText(value, "note tag");
    if (Array.from(tag).length > 32) throw new Error("A note tag can have up to 32 characters.");
    return tag;
  });
  const sourceSessionId = optionalText(input.sourceSessionId, "source session ID");
  return { projectPath, title, content, tags, ...(sourceSessionId === undefined ? {} : { sourceSessionId }) };
}

function storedNote(value: unknown): ProjectNote {
  const input = request(value);
  const { id, createdAt, updatedAt } = input;
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt) ||
      typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) throw new Error("Invalid note timestamps.");
  return { id: requiredText(id, "note ID"), ...noteFields(input), createdAt, updatedAt };
}

function clipContent(content: string): string {
  if (Buffer.byteLength(content) <= MAX_ARTIFACT_BYTES) return content;
  const bytes = Buffer.from(content);
  let end = MAX_ARTIFACT_BYTES;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString("utf8", 0, end);
}

type ExtractedArtifact = Omit<ArtifactItem, "id" | "messageId" | "createdAt">;

function messageArtifacts(text: string): ExtractedArtifact[] {
  const lines = text.split(/\r?\n/u);
  const artifacts: ExtractedArtifact[] = [];
  let fence: { marker: string; line: number; language?: string } | undefined;
  let heading: string | undefined;
  let checklist = false;
  for (const [line, value] of lines.entries()) {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(value)?.[1];
      if (!close || close[0] !== fence.marker[0] || close.length < fence.marker.length) continue;
      const indent = lines[fence.line].match(/^ */u)![0].length;
      const block = lines.slice(fence.line + 1, line).map((item) => {
        const leading = item.match(/^ */u)![0].length;
        return item.slice(Math.min(indent, leading));
      });
      const language = fence.language;
      if (language?.toLowerCase() === "mermaid" && block.some((item) => item.trim())) {
        artifacts.push({ kind: "mermaid", title: "Mermaid diagram", subtitle: "Mermaid", content: block.join("\n"), language: "mermaid" });
      } else if (language?.toLowerCase() !== "mermaid" && block.length >= 6 && block.some((item) => item.trim())) {
        artifacts.push({ kind: "code", title: "Code block", subtitle: language ?? "Plain text", content: block.join("\n"), language });
      }
      fence = undefined;
      continue;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(value);
    if (opening && (opening[1][0] !== "`" || !opening[2].includes("`"))) {
      fence = { marker: opening[1], line, language: opening[2].trim().split(/\s+/u)[0]?.slice(0, 64) || undefined };
      continue;
    }
    heading ??= /^ {0,3}#{1,2}[ \t]+(.+?)\s*#*\s*$/u.exec(value)?.[1];
    checklist ||= /^\s*(?:[-+*]|\d+[.)])\s+\[[ xX]\]\s+/u.test(value);
  }
  if (text.length >= 300 && (heading || checklist)) {
    artifacts.push({ kind: "markdown", title: heading?.slice(0, 160) ?? "Checklist", subtitle: "Assistant message", content: text });
  }
  return artifacts;
}

const FILE_EDIT_TOOL = /^(?:edit|write|multi_?edit|edit_?file|write_?file|create_?file|replace_?file_?content|multi_?replace_?file_?content|write_?to_?file)$/iu;
const PATH_FIELDS = ["file", "file_path", "filePath", "path", "AbsolutePath", "TargetFile", "target_file"];

function fileArtifacts(entry: TranscriptEntry): ExtractedArtifact[] {
  const name = entry.name?.split("__").at(-1) ?? "";
  if (name !== "apply_patch" && !FILE_EDIT_TOOL.test(name)) return [];
  let args: unknown = entry.text;
  try { args = JSON.parse(entry.text); } catch { /* Codex patch inputs may be plain text. */ }
  const input = record(args);
  const files = new Map<string, ExtractedArtifact>();
  const add = (filePath: unknown, content = "") => {
    if (typeof filePath !== "string" || !filePath.trim() || /[\x00-\x1f\x7f]/u.test(filePath)) return;
    files.set(filePath, { kind: "file", title: basename(filePath) || filePath, subtitle: filePath, filePath, content });
  };
  if (name === "apply_patch") {
    const patch = typeof args === "string" ? args : input?.patch ?? input?.input;
    if (typeof patch === "string") {
      for (const [, path] of patch.matchAll(/^\*\*\* (?:(?:Add|Update) File|Move to): (.+)\r?$/gmu)) add(path);
    }
  } else if (input) {
    for (const key of PATH_FIELDS) add(input[key], typeof input.content === "string" ? input.content : "");
    for (const key of ["files", "paths"]) {
      const values = input[key];
      if (!Array.isArray(values)) continue;
      for (const value of values) {
        if (typeof value === "string") add(value);
        else for (const field of PATH_FIELDS) add(record(value)?.[field]);
      }
    }
  }
  return [...files.values()];
}

export class MobileArtifacts {
  private readonly notesPath: string;
  private readonly now: () => number;

  constructor(private readonly options: MobileArtifactsOptions) {
    this.notesPath = resolve(options.dataDirectory, "project-notes.json");
    this.now = options.now ?? Date.now;
  }

  async listArtifacts(value: unknown): Promise<{ sessionId: string; artifacts: ArtifactItem[] }> {
    const sessionId = requiredText(request(value).sessionId, "session ID");
    const entries = (await this.options.readSessionTranscript(sessionId))?.entries ?? [];
    const failedCalls = new Set(entries.flatMap(({ kind, callID, failed, text }) =>
      kind === "result" && callID && (failed || /^(?:Chunk ID: [^\n]*\r?\n(?:Wall time: [^\n]*\r?\n)?)?(?:Process exited with code |Exit code: )[1-9]\d*\b/u.test(text))
        ? [callID] : []));
    const artifacts: ArtifactItem[] = [];
    // The transcript reader delivers events in record order from oldest to newest.
    for (let index = entries.length - 1; index >= 0 && artifacts.length < MAX_ARTIFACTS; index--) {
      const entry = entries[index];
      const extracted = entry.kind === "assistant" ? messageArtifacts(entry.text)
        : entry.kind === "tool" && !entry.failed && !failedCalls.has(entry.callID ?? "") ? fileArtifacts(entry) : [];
      const createdAt = entry.at ? Date.parse(entry.at) : NaN;
      for (let i = extracted.length - 1; i >= 0 && artifacts.length < MAX_ARTIFACTS; i--) {
        const item = extracted[i];
        const id = createHash("sha256").update(JSON.stringify([sessionId, entry.id, item.kind, item.filePath ?? i])).digest("hex");
        artifacts.push({
          ...item, id, content: clipContent(item.content), messageId: entry.id,
          ...(Number.isFinite(createdAt) ? { createdAt } : {}),
        });
      }
    }
    return { sessionId, artifacts };
  }

  async listNotes(value?: unknown): Promise<{ notes: ProjectNote[] }> {
    const projectPath = optionalText(value === undefined ? undefined : request(value).projectPath, "project path");
    const notes = await this.readNotes();
    return { notes: notes.filter((note) => projectPath === undefined || note.projectPath === projectPath)
      .sort((a, b) => b.updatedAt - a.updatedAt) };
  }

  async saveNote(value: unknown): Promise<{ note: ProjectNote }> {
    const input = request(value);
    const id = optionalText(input.id, "note ID");
    const fields = noteFields(input);
    return this.mutateNotes(async (notes) => {
      const index = id === undefined ? -1 : notes.findIndex((note) => note.id === id);
      if (id !== undefined && index < 0) throw new Error("Project note was not found. Reload project notes and try again.");
      if (index < 0 && notes.length >= MAX_NOTES) throw new Error("Delete a project note before adding more than 200.");
      const updatedAt = this.now();
      const note = { id: id ?? randomUUID(), ...fields, createdAt: notes[index]?.createdAt ?? updatedAt, updatedAt };
      if (index < 0) notes.unshift(note);
      else notes[index] = note;
      await writeMobileFile(this.notesPath, JSON.stringify(notes));
      return { note };
    });
  }

  async deleteNote(value: unknown): Promise<{ deleted: true; id: string }> {
    const id = requiredText(request(value).id, "note ID");
    return this.mutateNotes(async (notes) => {
      await writeMobileFile(this.notesPath, JSON.stringify(notes.filter((note) => note.id !== id)));
      return { deleted: true, id };
    });
  }

  private async readNotes(): Promise<ProjectNote[]> {
    const json = await readFile(this.notesPath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "[]";
      throw new Error("Project notes could not be read on the Mac.", { cause: error });
    });
    try {
      const parsed: unknown = JSON.parse(json);
      if (Array.isArray(parsed) && parsed.length <= MAX_NOTES) {
        const notes = parsed.map(storedNote);
        if (new Set(notes.map(({ id }) => id)).size === notes.length) return notes;
      }
    } catch { /* Fail closed before a write can replace the existing notes. */ }
    throw new Error("Project notes on the Mac are invalid. Restore the notes file before editing.");
  }

  private mutateNotes<T>(operation: (notes: ProjectNote[]) => Promise<T>): Promise<T> {
    const run = async () => operation(await this.readNotes());
    const pending = (noteWrites.get(this.notesPath) ?? Promise.resolve()).then(run, run).finally(() => {
      if (noteWrites.get(this.notesPath) === pending) noteWrites.delete(this.notesPath);
    });
    noteWrites.set(this.notesPath, pending);
    return pending;
  }
}
