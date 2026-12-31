import { chmod, lstat, readFile, readdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FLOATING_LOCAL_HOST_ID } from "../../shared/floating-workspace";
import { LocalHostRunner, makeScratch, testHost, type Scratch } from "../workbench/git-actions/git-actions-test-support";
import { MARKDOWN_DOCUMENT_LIMIT, MarkdownDocumentService } from "./MarkdownDocumentService";

let scratch: Scratch;
let runner: LocalHostRunner;
let documents: MarkdownDocumentService;
let filePath: string;
beforeEach(() => {
  scratch = makeScratch("elo-md-");
  runner = new LocalHostRunner(scratch.env);
  documents = new MarkdownDocumentService(runner);
  filePath = join(scratch.root, "文档 'title'.md");
});
afterEach(() => scratch.cleanup());

describe.each([
  { name: "local", host: { ...testHost, address: "localhost" }, local: true },
  { name: "floating", host: { ...testHost, id: FLOATING_LOCAL_HOST_ID }, local: true },
  { name: "SSH", host: testHost, local: false },
])("$name Markdown documents", ({ host, local }) => {
  const read = () => documents.readDocument(host, local, filePath);
  const save = (content: string, expectedDiskVersion?: string, forceOverwrite?: boolean) =>
    documents.saveDocument(host, local, { hostId: host.id, filePath, content, expectedDiskVersion, forceOverwrite });

  it("round-trips BOM and CRLF with atomic replacement and a stable version", async () => {
    await writeFile(filePath, "\uFEFF标题\r\nline\r\n");
    await chmod(filePath, 0o640);
    const original = await lstat(filePath);
    const doc = await read();
    expect(doc).toMatchObject({ kind: "text", path: filePath, canonicalPath: filePath, content: "标题\nline\n",
      eol: "crlf", hasBom: true, sizeBytes: original.size, modifiedAt: expect.any(Number) });
    expect((await read()).diskVersion).toBe(doc.diskVersion);
    const saved = await save("改动\nnext\r\n", doc.diskVersion);
    expect(saved).toMatchObject({ ok: true, canonicalPath: filePath, sizeBytes: Buffer.byteLength("\uFEFF改动\r\nnext\r\n") });
    if (!saved.ok) throw new Error("Save failed");
    expect(await readFile(filePath, "utf8")).toBe("\uFEFF改动\r\nnext\r\n");
    const info = await lstat(filePath);
    expect(info.ino).not.toBe(original.ino);
    expect(info.mode & 0o777).toBe(0o640);
    expect(saved.diskVersion).not.toBe(doc.diskVersion);
    expect((await read()).diskVersion).toBe(saved.diskVersion);
    expect(await documents.readVersions(host, local, [filePath], new AbortController().signal)).toEqual([saved.diskVersion]);
    if (local) expect(runner.calls).toHaveLength(0);
    else expect(runner.calls.some(call => call.stdin === Buffer.from("\uFEFF改动\r\nnext\r\n").toString("base64"))).toBe(true);
  });

  it("creates without a baseline, refuses stale, absent and deleted versions, and allows explicit overwrite", async () => {
    const created = await save("one\n");
    if (!created.ok) throw new Error("Create failed");
    expect((await read()).diskVersion).toBe(created.diskVersion);
    await writeFile(filePath, "two\n");
    const other = await read();
    for (const baseline of [created.diskVersion, undefined]) {
      expect(await save("three", baseline)).toMatchObject({
        ok: false, conflict: true, diskContent: "two\n", diskVersion: other.diskVersion, modifiedAt: other.modifiedAt,
      });
    }
    expect(await readFile(filePath, "utf8")).toBe("two\n");
    expect(await save("forced\r\n", created.diskVersion, true)).toMatchObject({ ok: true });
    expect(await readFile(filePath, "utf8")).toBe("forced\n");
    await unlink(filePath);
    expect(await save("three", other.diskVersion)).toMatchObject({ ok: false, conflict: true, diskVersion: "missing", diskContent: null });
    await expect(read()).rejects.toThrow(/not found/);
  });

  it("rejects NULs and malformed UTF-8 without overwriting binary data", async () => {
    for (const bytes of [Buffer.from("abc\0def"), Buffer.from([0xff, 0xfe, 0x80])]) {
      await writeFile(filePath, bytes);
      const binary = await read();
      expect(binary.kind).toBe("binary");
      expect(await save("oops", binary.diskVersion)).toEqual({ ok: false, kind: "binary" });
      expect(await readFile(filePath)).toEqual(bytes);
    }
  });

  it("uses a 4 MiB byte limit on both sides, including the BOM and expanded newlines", async () => {
    const text = "é".repeat(MARKDOWN_DOCUMENT_LIMIT / 2);
    const saved = await save(text);
    expect(saved).toMatchObject({ ok: true, sizeBytes: MARKDOWN_DOCUMENT_LIMIT });
    const doc = await read();
    expect(doc.kind === "text" && doc.content === text).toBe(true);
    expect(await save(text + "!", doc.diskVersion)).toMatchObject({
      ok: false, kind: "too-large", limitBytes: MARKDOWN_DOCUMENT_LIMIT, sizeBytes: MARKDOWN_DOCUMENT_LIMIT + 1,
    });
    await writeFile(filePath, "\uFEFFx\r\n");
    expect(await save(text + "\n", (await read()).diskVersion)).toMatchObject({
      ok: false, kind: "too-large", sizeBytes: MARKDOWN_DOCUMENT_LIMIT + 5,
    });
    expect(await readFile(filePath, "utf8")).toBe("\uFEFFx\r\n");
    await writeFile(filePath, "\uFEFF\r\n" + text);
    const large = await read();
    expect(large).toMatchObject({ kind: "too-large", limitBytes: MARKDOWN_DOCUMENT_LIMIT, sizeBytes: MARKDOWN_DOCUMENT_LIMIT + 5,
      hasBom: true, eol: "crlf" });
    expect(large).not.toHaveProperty("content");
  });

  it("isolates missing and unreadable entries in metadata-only batches", async () => {
    await writeFile(filePath, "data");
    const { diskVersion } = await read();
    expect(await documents.readVersions(host, local, [scratch.root, filePath, join(scratch.root, "gone")],
      new AbortController().signal)).toEqual([null, diskVersion, "missing"]);
  });

  it("serializes writes through aliases of the same document and leaves no staging files", async () => {
    await writeFile(filePath, "first");
    const alias = join(scratch.root, "alias.md");
    await symlink(filePath, alias);
    const expectedDiskVersion = (await read()).diskVersion;
    const results = await Promise.all([filePath, alias, filePath].map((target, index) =>
      documents.saveDocument(host, local, { hostId: host.id, filePath: target, content: "version " + index, expectedDiskVersion })));
    expect(results.filter(result => result.ok)).toHaveLength(1);
    const content = "version " + results.findIndex(result => result.ok);
    for (const result of results) if (!result.ok) expect(result).toMatchObject({ conflict: true, diskContent: content });
    expect(await readFile(alias, "utf8")).toBe(content);
    expect((await lstat(alias)).isSymbolicLink()).toBe(true);
    expect((await readdir(scratch.root)).some(path => path.startsWith(".elo-md-"))).toBe(false);
  });
});

it("rejects unsafe paths and inconsistent host IDs before executing SSH", async () => {
  for (const path of ["relative.md", "/a/../b.md", "/a\0.md", "/a\n.md", "/"]) {
    await expect(documents.readDocument(testHost, false, path)).rejects.toThrow(/Invalid/);
  }
  await expect(documents.saveDocument(testHost, false, { filePath, hostId: "other", content: "" })).rejects.toThrow(/Invalid/);
  expect(runner.calls).toHaveLength(0);
});

it("keeps SSH saves in order across a failed commit without caching later path lookups", async () => {
  await writeFile(filePath, "this is the original");
  const original = runner.run.bind(runner);
  const attempts: string[] = [];
  const run = vi.spyOn(runner, "run").mockImplementation(async (host, argv, options) => {
    if (argv.includes("commit")) {
      attempts.push(Buffer.from(options!.stdin!, "base64").toString());
      if (attempts.length === 1) throw new Error("SSH disconnected");
    }
    return original(host, argv, options);
  });
  const save = (content: string) =>
    documents.saveDocument(testHost, false, { hostId: testHost.id, filePath, content, forceOverwrite: true });
  const lookups = () => run.mock.calls.filter(([, argv]) => argv.includes("resolve"));
  const results = await Promise.allSettled([save("one"), save("two"), save("three")]);
  expect(results).toMatchObject([
    { status: "rejected", reason: new Error("SSH disconnected") },
    { status: "fulfilled", value: { ok: true } },
    { status: "fulfilled", value: { ok: true } },
  ]);
  expect(attempts).toEqual(["one", "two", "three"]);
  expect(await readFile(filePath, "utf8")).toBe("three");
  expect(lookups()).toHaveLength(1);
  expect(await save("four")).toMatchObject({ ok: true });
  expect(lookups()).toHaveLength(2);
});

it("checks the current disk version again at the final remote replace", async () => {
  await writeFile(filePath, "initial");
  const expectedDiskVersion = (await documents.readDocument(testHost, false, filePath)).diskVersion;
  const original = runner.run.bind(runner);
  vi.spyOn(runner, "run").mockImplementation(async (host, argv, options) => {
    if (options?.stdin !== undefined) await writeFile(filePath, "changed during save");
    return original(host, argv, options);
  });
  const result = await documents.saveDocument(testHost, false, { hostId: testHost.id, filePath, content: "overwrite", expectedDiskVersion });
  expect(result).toMatchObject({ ok: false, conflict: true, diskContent: "changed during save" });
  expect(await readFile(filePath, "utf8")).toBe("changed during save");
  expect((await readdir(scratch.root)).some(path => path.startsWith(".elo-md-"))).toBe(false);
});
