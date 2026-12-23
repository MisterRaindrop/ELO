import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TerminalSplitLayout } from "../../shared/contracts";
import { TerminalLayoutStore, sanitizeTerminalLayout } from "./TerminalLayoutStore";

const split: TerminalSplitLayout = {
  root: {
    type: "split", direction: "vertical", ratio: 0.3,
    first: { type: "leaf", leafId: "a" },
    second: { type: "split", direction: "horizontal", first: { type: "leaf", leafId: "b" }, second: { type: "leaf", leafId: "c" } },
  },
  activeLeafId: "b",
};

describe("TerminalLayoutStore", () => {
  let dataDirectory: string;
  beforeEach(async () => { dataDirectory = await fs.mkdtemp(path.join(tmpdir(), "moshi-terminal-layouts-")); });
  afterEach(async () => { await fs.rm(dataDirectory, { recursive: true, force: true }); });

  it("keeps a tab's split across restarts, in a file only this user can read", async () => {
    await new TerminalLayoutStore({ dataDirectory }).set("a", split);
    const reopened = new TerminalLayoutStore({ dataDirectory });
    await expect(reopened.list()).resolves.toEqual({ a: split });
    if (process.platform !== "win32") expect((await fs.stat(reopened.filePath)).mode & 0o777).toBe(0o600);
    expect(path.basename(reopened.filePath)).toBe("terminal-layouts.json");
  });

  it("forgets a layout set to nothing or to a single pane", async () => {
    const store = new TerminalLayoutStore({ dataDirectory });
    await store.set("a", split);
    await store.set("b", split);
    await store.set("a", null);
    await store.set("b", { root: { type: "leaf", leafId: "b" }, activeLeafId: "b" });
    await expect(new TerminalLayoutStore({ dataDirectory }).list()).resolves.toEqual({});
  });

  it("drops a damaged layout on load and keeps the others", async () => {
    await fs.writeFile(path.join(dataDirectory, "terminal-layouts.json"), JSON.stringify({
      version: 1,
      layouts: { good: split, bad: { root: { type: "split", direction: "diagonal" } } },
    }));
    await expect(new TerminalLayoutStore({ dataDirectory }).list()).resolves.toEqual({ good: split });
  });

  it("sets a damaged file aside and keeps splits again from scratch", async () => {
    const file = path.join(dataDirectory, "terminal-layouts.json");
    await fs.writeFile(file, "{ not json");
    const store = new TerminalLayoutStore({ dataDirectory });
    await expect(store.list()).resolves.toEqual({});
    await store.set("a", split);
    await expect(new TerminalLayoutStore({ dataDirectory }).list()).resolves.toEqual({ a: split });
    await expect(fs.readFile(`${file}.damaged`, "utf8")).resolves.toBe("{ not json");
  });

  it("refuses a layout with a session in it twice, and moves a lost focus onto a pane", () => {
    expect(() => sanitizeTerminalLayout({
      root: { type: "split", direction: "vertical", first: { type: "leaf", leafId: "a" }, second: { type: "leaf", leafId: "a" } },
      activeLeafId: "a",
    })).toThrow(/twice/u);
    expect(sanitizeTerminalLayout({ ...split, activeLeafId: "gone", expandedLeafId: "gone" })).toEqual({ ...split, activeLeafId: "a" });
  });

  it("keeps ratios inside the tab", () => {
    const wild = sanitizeTerminalLayout({ ...split, root: { ...split.root, ratio: 7 } });
    expect(wild.root.type === "split" && wild.root.ratio).toBe(0.98);
  });
});
