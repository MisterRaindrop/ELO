import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MobileProjectBrowser } from "./mobile-project-browser";

describe("local mobile project folder browser", () => {
  let directory: string; let browser: MobileProjectBrowser;
  beforeEach(async () => { directory = await realpath(await mkdtemp(join(tmpdir(), "moshi-project-browser-"))); browser = new MobileProjectBrowser(directory); });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it("lists folders without reading files and supports hidden folders and canonical navigation", async () => {
    for (const name of ["项目 10", "项目 2", ".hidden", "empty"]) await mkdir(join(directory, name));
    await writeFile(join(directory, "credential.txt"), "synthetic-secret-never-returned");
    await symlink(join(directory, "项目 2"), join(directory, "linked"));
    const result = await browser.list({});
    expect(result).toMatchObject({ path: directory, parentPath: dirname(directory), truncated: false });
    const names = result.entries.map((entry) => entry.name);
    expect(new Set(names)).toEqual(new Set(["empty", "项目 2", "项目 10"]));
    expect(names.indexOf("项目 2")).toBeLessThan(names.indexOf("项目 10"));
    expect(JSON.stringify(result)).not.toMatch(/credential|secret|hidden|linked/u);
    expect((await browser.list({ showHidden: true })).entries.map((entry) => entry.name)).toContain(".hidden");
    expect(await browser.list({ path: join(directory, "linked") })).toEqual({ path: join(directory, "项目 2"), parentPath: directory, entries: [], truncated: false });
    expect(await readFile(join(directory, "credential.txt"), "utf8")).toBe("synthetic-secret-never-returned");
  });
  it("rejects malformed input, missing folders and ordinary files in both en and zh-CN", async () => {
    for (const input of [null, [], "path", { path: 1 }, { path: "~/project" }, { path: "relative" }, { path: "/tmp\nproject" }, { path: "/" + "x".repeat(4096) }, { showHidden: "true" }, { language: "fr" }]) {
      await expect(browser.list(input)).rejects.toThrow();
    }
    await writeFile(join(directory, "plain"), "test");
    for (const name of ["missing", "plain"]) {
      await expect(browser.list({ path: join(directory, name), language: "en" })).rejects.toThrow("no longer exists or is not a directory");
      await expect(browser.list({ path: join(directory, name), language: "zh-CN" })).rejects.toThrow("已不存在或不是目录");
    }
  });
  it.skipIf(process.platform === "win32")("reports permission failure in en and zh-CN and can retry after permission is restored", async () => {
    const locked = join(directory, "locked"); await mkdir(locked); await chmod(locked, 0);
    try {
      await expect(browser.list({ path: locked, language: "en" })).rejects.toThrow("ELO does not have permission");
      await expect(browser.list({ path: locked, language: "zh-CN" })).rejects.toThrow("ELO 暂时没有读取此文件夹的权限");
    }
    finally { await chmod(locked, 0o700); }
    expect((await browser.list({ path: locked })).entries).toEqual([]);
  });
  it("sorts folders with numeric order in both en and zh-CN locales", async () => {
    for (const name of ["alpha-10", "alpha-2", "beta-1"]) await mkdir(join(directory, name));
    const enResult = await new MobileProjectBrowser(directory, "en").list({});
    expect(enResult.entries.map((entry) => entry.name)).toEqual(["alpha-2", "alpha-10", "beta-1"]);
    const zhResult = await new MobileProjectBrowser(directory, "zh-CN").list({});
    expect(zhResult.entries.map((entry) => entry.name)).toEqual(["alpha-2", "alpha-10", "beta-1"]);
  });
  it("bounds large listings and marks partial results", async () => {
    await Promise.all(Array.from({ length: 501 }, (_, index) => mkdir(join(directory, `folder-${index}`))));
    const result = await browser.list({});
    expect(result.entries).toHaveLength(500); expect(result.truncated).toBe(true);
  });
});
