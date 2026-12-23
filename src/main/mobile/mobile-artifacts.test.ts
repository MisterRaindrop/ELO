import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MobileArtifacts, type ProjectNote } from "./mobile-artifacts";

type Options = ConstructorParameters<typeof MobileArtifacts>[0];
type Entry = NonNullable<NonNullable<Awaited<ReturnType<Options["readSessionTranscript"]>>>["entries"]>[number];
let dataDirectory: string;

beforeEach(async () => { dataDirectory = await mkdtemp(join(tmpdir(), "moshi-artifacts-")); });
afterEach(async () => { await rm(dataDirectory, { recursive: true, force: true }); });

function fixture(entries: Entry[] = []) {
  let time = 100;
  const readSessionTranscript = vi.fn<Options["readSessionTranscript"]>().mockResolvedValue({ entries });
  const artifacts = new MobileArtifacts({ dataDirectory, readSessionTranscript, now: () => time++ });
  return { artifacts, readSessionTranscript };
}

const noteInput = { projectPath: "/projects/elo", title: "Next release", content: "Run the mobile tests.", tags: ["release"], sourceSessionId: "session" };
const sixLines = "one\ntwo\nthree\nfour\nfive\nsix";
const fenced = (language: string, content: string) => ["```" + language, content, "```"].join("\n");

describe("mobile artifacts", () => {
  it("extracts assistant reports, checklists, Mermaid, code and edited files in transcript order", async () => {
    const report = "# Release notes\n" + "Describe the changes and verification. ".repeat(9);
    const checklist = "- [ ] Ship the build\n" + "Confirm the release checks. ".repeat(12);
    const mermaid = "graph TD\n  A --> B";
    const at = "2026-12-12T01:00:00.000Z";
    const { artifacts, readSessionTranscript } = fixture([
      { id: "user", kind: "user", text: fenced("mermaid", mermaid) },
      { id: "report", kind: "assistant", text: report },
      { id: "checklist", kind: "assistant", text: checklist },
      { id: "read", kind: "tool", text: '{"file_path":"ignore.txt"}', name: "Read" },
      { id: "edit", kind: "tool", text: '{"file_path":"src/a.ts","content":"export {};"}', name: "Write" },
      { id: "patch", kind: "tool", text: "*** Begin Patch\n*** Update File: src/b.ts\n*** Delete File: src/deleted.ts\n*** End Patch", name: "apply_patch" },
      { id: "failed", kind: "tool", text: '{"file_path":"missing.txt"}', name: "Edit", callID: "failed-call" },
      { id: "result", kind: "result", text: "Permission denied", callID: "failed-call", failed: true },
      { id: "codex-failure", kind: "tool", text: "*** Add File: missing2.txt", name: "apply_patch", callID: "codex-call" },
      { id: "codex-result", kind: "result", text: "Chunk ID: abc\nWall time: 0 seconds\nProcess exited with code 1\nOutput:\nPatch failed", callID: "codex-call" },
      { id: "short", kind: "assistant", text: fenced("sh", "echo hi") },
      { id: "code", kind: "assistant", text: fenced("ts", sixLines), at },
      { id: "diagram", kind: "assistant", text: fenced("Mermaid", mermaid), at },
    ]);
    const result = await artifacts.listArtifacts({ sessionId: "session" });
    expect(readSessionTranscript).toHaveBeenCalledExactlyOnceWith("session");
    expect(result).toMatchObject({ sessionId: "session", artifacts: [
      { kind: "mermaid", content: mermaid, messageId: "diagram", createdAt: Date.parse(at) },
      { kind: "code", language: "ts", content: sixLines, messageId: "code" },
      { kind: "file", filePath: "src/b.ts", messageId: "patch" },
      { kind: "file", filePath: "src/a.ts", content: "export {};", messageId: "edit" },
      { kind: "markdown", title: "Checklist", content: checklist },
      { kind: "markdown", title: "Release notes", content: report },
    ] });
    expect(new Set(result.artifacts.map(({ id }) => id)).size).toBe(6);
    await expect(artifacts.listArtifacts({ sessionId: "session" })).resolves.toEqual(result);
  });

  it("excludes headings inside fences and supports longer fences with nested backticks", async () => {
    const text = ["````md", "# Only a code comment", "```", "line", "line", "line", "long ".repeat(65), "````"].join("\n");
    const { artifacts } = fixture([{ id: "code", kind: "assistant", text }]);
    const result = await artifacts.listArtifacts({ sessionId: "session" });
    expect(result.artifacts).toMatchObject([{ kind: "code", language: "md", content: expect.stringContaining("\n```\n") }]);
  });

  it("keeps the newest 40 and caps content at a UTF-8 character boundary", async () => {
    const entries = Array.from({ length: 50 }, (_, i): Entry => ({
      id: String(i), kind: "assistant", text: fenced("mermaid", "x" + "🐢".repeat(8_300)),
    }));
    const { artifacts } = fixture(entries);
    const result = await artifacts.listArtifacts({ sessionId: "session" });
    expect(result.artifacts.map(({ messageId }) => messageId)).toEqual(Array.from({ length: 40 }, (_, i) => String(49 - i)));
    for (const { content } of result.artifacts) {
      expect(Buffer.byteLength(content)).toBe(32_765);
      expect(content).toBe("x" + "🐢".repeat(8_191));
    }
  });

  it("validates the session ID and handles an unavailable transcript", async () => {
    const { artifacts, readSessionTranscript } = fixture();
    for (const input of [undefined, [], {}, { sessionId: 7 }, { sessionId: "bad\0id" }, { sessionId: " " }]) {
      await expect(artifacts.listArtifacts(input)).rejects.toThrow(/Invalid/u);
    }
    expect(readSessionTranscript).not.toHaveBeenCalled();
    readSessionTranscript.mockResolvedValueOnce(undefined);
    await expect(artifacts.listArtifacts({ sessionId: "gone" })).resolves.toEqual({ sessionId: "gone", artifacts: [] });
  });
});

describe("persistent project notes", () => {
  it("filters and sorts notes across instances, preserves creation time, and persists deletion privately", async () => {
    const { artifacts } = fixture();
    await expect(artifacts.listNotes()).resolves.toEqual({ notes: [] });
    const { note: first } = await artifacts.saveNote(noteInput);
    const { note: other } = await artifacts.saveNote({ ...noteInput, projectPath: "/other" });
    const { note: changed } = await artifacts.saveNote({ ...noteInput, id: first.id, title: "Revised" });
    expect(changed).toEqual({ ...first, title: "Revised", updatedAt: 102 });
    expect(first.id).toMatch(/^[\da-f-]{36}$/u);
    const reopened = fixture().artifacts;
    await expect(reopened.listNotes({})).resolves.toEqual({ notes: [changed, other] });
    await expect(reopened.listNotes({ projectPath: noteInput.projectPath })).resolves.toEqual({ notes: [changed] });
    await expect(reopened.deleteNote({ id: first.id })).resolves.toEqual({ deleted: true, id: first.id });
    await expect(reopened.deleteNote({ id: first.id })).resolves.toEqual({ deleted: true, id: first.id });
    const path = join(dataDirectory, "project-notes.json");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual([other]);
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readdir(dataDirectory)).toEqual(["project-notes.json"]);
  });

  it("reports corrupt storage without replacing it during save or delete", async () => {
    const { artifacts } = fixture();
    const path = join(dataDirectory, "project-notes.json");
    for (const contents of ["[{", "{}", "[{}]", '[{"id":"x","createdAt":0,"updatedAt":0}]']) {
      await writeFile(path, contents);
      await expect(artifacts.listNotes()).rejects.toThrow(/notes on the Mac are invalid/u);
      await expect(artifacts.saveNote(noteInput)).rejects.toThrow(/notes on the Mac are invalid/u);
      await expect(artifacts.deleteNote({ id: "x" })).rejects.toThrow(/notes on the Mac are invalid/u);
      expect(await readFile(path, "utf8")).toBe(contents);
    }
  });

  it("serializes writes across instances", async () => {
    const { artifacts } = fixture();
    const otherInstance = fixture().artifacts;
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      (i % 2 === 0 ? artifacts : otherInstance).saveNote({ ...noteInput, title: String(i) }),
    ));
    const { notes } = await artifacts.listNotes();
    expect(notes.map(({ id }) => id).sort()).toEqual(results.map(({ note }) => note.id).sort());
  });

  it("validates field values and exact byte and character limits", async () => {
    const { artifacts } = fixture();
    const content = "🐢".repeat(16_384);
    await expect(artifacts.saveNote({ ...noteInput, title: "甲".repeat(160), content, tags: Array(8).fill("🐢".repeat(32)) }))
      .resolves.toMatchObject({ note: { content } });
    for (const fields of [
      { projectPath: "" }, { projectPath: "/bad\0path" }, { id: "bad\0id" }, { sourceSessionId: "\0" },
      { title: "" }, { title: "a".repeat(161) }, { title: "a\0" }, { content: "" }, { content: content + "x" },
      { content: "x\0" }, { tags: Array(9).fill("a") }, { tags: ["a".repeat(33)] }, { tags: ["a\0"] }, { tags: [7] },
    ]) await expect(artifacts.saveNote({ ...noteInput, ...fields })).rejects.toThrow();
    await expect(artifacts.listNotes({ projectPath: 10 })).rejects.toThrow(/project path/u);
    await expect(artifacts.deleteNote({ id: " " })).rejects.toThrow(/note ID/u);
    await expect(artifacts.saveNote({ ...noteInput, id: "missing" })).rejects.toThrow(/not found/u);
  });

  it("enforces the 200-note limit without blocking updates and saves again after deletion", async () => {
    const { artifacts } = fixture();
    const notes: ProjectNote[] = Array.from({ length: 200 }, (_, i) => ({
      ...noteInput, id: String(i), createdAt: 1, updatedAt: 1,
    }));
    await writeFile(join(dataDirectory, "project-notes.json"), JSON.stringify(notes));
    await expect(artifacts.saveNote(noteInput)).rejects.toThrow(/200/u);
    await expect(artifacts.saveNote({ ...noteInput, id: notes[0].id, title: "At capacity" })).resolves.toMatchObject({
      note: { id: notes[0].id, title: "At capacity", createdAt: 1 },
    });
    await artifacts.deleteNote({ id: notes[1].id });
    await artifacts.saveNote(noteInput);
    expect((await artifacts.listNotes()).notes).toHaveLength(200);
  });
});
