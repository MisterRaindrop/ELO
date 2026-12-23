import { existsSync, fsyncSync, linkSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createExclusiveFile, isPrivateDir, readPrivateFile } from "./private-files";

const hooks = vi.hoisted(() => ({ onWrite: () => {} }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    writeSync: (...args: Parameters<typeof fs.writeSync>) => { hooks.onWrite(); return fs.writeSync(...args); },
    fsyncSync: vi.fn(fs.fsyncSync),
    linkSync: vi.fn(fs.linkSync),
  };
});

describe("exclusive private publication", () => {
  let dir: string;
  afterEach(() => {
    hooks.onWrite = () => {};
    vi.clearAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the canonical name invisible until the complete private file is synced, then links it exclusively", () => {
    dir = mkdtempSync(join(tmpdir(), "zzp-"));
    const path = join(dir, "restore-1.claim");
    const content = '{"pid":1001,"nonce":"daemon-a","startedAtMs":1}\n';
    hooks.onWrite = () => expect(existsSync(path)).toBe(false);
    expect(createExclusiveFile(path, content)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(content);
    if (process.platform !== "win32") expect(lstatSync(path).mode & 0o777).toBe(0o600);
    expect(isPrivateDir(dir)).toBe(true);
    expect(readPrivateFile(path, 1024)).toBe(content);
    expect(fsyncSync).toHaveBeenCalledOnce();
    expect(linkSync).toHaveBeenCalledOnce();
    expect(vi.mocked(fsyncSync).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(linkSync).mock.invocationCallOrder[0]);
    hooks.onWrite = () => {};
    expect(createExclusiveFile(path, "replacement")).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(content);
    expect(readdirSync(dir)).toEqual(["restore-1.claim"]);
  });
});
