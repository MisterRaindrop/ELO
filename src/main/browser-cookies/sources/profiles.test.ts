import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isProfilePathContained, isSafeProfileDirectory } from "./profiles";

describe("profile identifiers", () => {
  it.each(["Default", "Profile 2", "工作", "abc.default-release"])("accepts %s", (name) => {
    expect(isSafeProfileDirectory(name)).toBe(true);
  });

  it.each([undefined, null, 0, {}, "", "  ", ".", "..", "/", "\\", "\0", "x/y", "..\\x", "x\0y"])(
    "rejects %j",
    (name) => {
      expect(isSafeProfileDirectory(name)).toBe(false);
    },
  );
});

describe("profile path containment", () => {
  const root = resolve("synthetic-root");
  const child = resolve(root, "a", "data");
  const sibling = resolve(root + "-other", "data");
  const wal = child + "-wal";

  afterEach(() => vi.restoreAllMocks());

  it("rejects lexical escapes and ambiguous relative paths before filesystem access", () => {
    const realpath = vi.spyOn(realpathSync, "native").mockImplementation(() => {
      throw new Error("unexpected filesystem access");
    });
    for (const path of [root, "a", sibling, child + sep + ".." + sep + "data"]) {
      expect(isProfilePathContained(root, path)).toBe(false);
    }
    expect(isProfilePathContained("relative", child)).toBe(false);
    expect(realpath).not.toHaveBeenCalled();
  });

  it("validates the sidecar independently of the main file and rejects sibling-prefix collisions", () => {
    vi.spyOn(realpathSync, "native").mockImplementation((path) => (path === wal ? sibling : String(path)));
    expect(isProfilePathContained(root, child)).toBe(true);
    expect(isProfilePathContained(root, wal)).toBe(false);
  });

  it("compares canonical paths for both an aliased root and its descendants", () => {
    const canonical = resolve("canonical");
    vi.spyOn(realpathSync, "native").mockImplementation((path) => String(path).replace(root, canonical));
    expect(isProfilePathContained(root, child)).toBe(true);
    expect(isProfilePathContained(root, wal)).toBe(true);
  });

  it("fails closed on inaccessible paths and dangling symlinks", () => {
    vi.spyOn(realpathSync, "native").mockImplementation((path) => {
      if (path === root) return root;
      throw new Error("unresolvable");
    });
    expect(isProfilePathContained(root, child)).toBe(false);
  });
});
