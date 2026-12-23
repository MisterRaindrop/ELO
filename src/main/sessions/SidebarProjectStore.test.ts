import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SidebarProjectStore, sanitizeSidebarProjects } from "./SidebarProjectStore";

describe("SidebarProjectStore", () => {
  let dataDirectory: string;
  beforeEach(async () => { dataDirectory = await fs.mkdtemp(path.join(tmpdir(), "moshi-sidebar-projects-")); });
  afterEach(async () => { await fs.rm(dataDirectory, { recursive: true, force: true }); });

  it("normalizes, deduplicates and persists scoped orders, merging equivalent scopes and cleaning deleted hosts", async () => {
    const store = new SidebarProjectStore({ dataDirectory });
    await store.save({ directories: [], expanded: [],
      directoryOrders: { " h1 ": [" /b/ ", "/a", "/b", "~", "", "relative", null], h2: ["/other"], bad: "not-an-array" },
      sessionOrders: {
        "h1\0/a/": ["session:s1", "chat:c1", "session:s1", "bare-id", "chat:", null, "session:bad\nline"],
        "h1\0/a": ["session:s2", "chat:c1"],
        "h2\0": ["session:unknown"],
        "bad": ["session:x"], "h1\0relative": ["session:x"], "h1\0/a\0extra": ["session:x"],
      },
    });
    const expected = { directories: [], expanded: [],
      directoryOrders: { h1: ["/b", "/a", "~", ""], h2: ["/other"] },
      sessionOrders: { "h1\0/a": ["session:s1", "chat:c1", "session:s2"], "h2\0": ["session:unknown"] },
    };
    await expect(new SidebarProjectStore({ dataDirectory }).get()).resolves.toEqual(expected);
    const copy = await store.get();
    copy.sessionOrders!["h1\0/a"].push("chat:mutated");
    await expect(store.get()).resolves.toEqual(expected);
    await store.removeHost("h2");
    await expect(new SidebarProjectStore({ dataDirectory }).get()).resolves.toEqual({ ...expected,
      directoryOrders: { h1: expected.directoryOrders.h1 }, sessionOrders: { "h1\0/a": expected.sessionOrders["h1\0/a"] },
    });
    await store.removeHost("h1");
    await expect(store.get()).resolves.toEqual({ directories: [], expanded: [] });
  });

  it("starts empty and keeps added directories and expanded projects across restarts, readable only by this user", async () => {
    const store = new SidebarProjectStore({ dataDirectory });
    await expect(store.get()).resolves.toEqual({ directories: [], expanded: [] });
    await store.save({ directories: [{ hostId: "h1", path: "/srv/app/" }, { hostId: "h2", path: "~/work" }], expanded: ["h1\u0000/srv/app"] });
    const reopened = new SidebarProjectStore({ dataDirectory });
    await expect(reopened.get()).resolves.toEqual({
      directories: [{ hostId: "h1", path: "/srv/app" }, { hostId: "h2", path: "~/work" }],
      expanded: ["h1\u0000/srv/app"],
    });
    if (process.platform !== "win32") expect((await fs.stat(reopened.filePath)).mode & 0o777).toBe(0o600);
    expect(path.basename(reopened.filePath)).toBe("sidebar-projects.json");
  });

  it("forgets a deleted host's directories, and its opened and folded folders", async () => {
    const store = new SidebarProjectStore({ dataDirectory });
    await store.save({
      directories: [{ hostId: "h1", path: "/a" }, { hostId: "h2", path: "/b" }],
      expanded: ["h1\u0000/a", "h2\u0000/b", "h2\u0000"],
      collapsed: ["h1\u0000/a", "h2\u0000/b", "h1\u0000/a"],
    });
    await expect(store.get()).resolves.toMatchObject({ collapsed: ["h1\u0000/a", "h2\u0000/b"] });
    await store.removeHost("h2");
    await expect(new SidebarProjectStore({ dataDirectory }).get()).resolves.toEqual({
      directories: [{ hostId: "h1", path: "/a" }],
      expanded: ["h1\u0000/a"],
      collapsed: ["h1\u0000/a"],
    });
    await store.removeHost("h1");
    await expect(new SidebarProjectStore({ dataDirectory }).get()).resolves.toEqual({ directories: [], expanded: [] });
  });

  it("keeps the worktrees the user showed, each once with an absolute path, and forgets a deleted host's", async () => {
    const store = new SidebarProjectStore({ dataDirectory });
    await store.save({
      directories: [],
      expanded: [],
      shownWorktrees: [{ hostId: "h1", path: "/w/a/" }, { hostId: "h1", path: "/w/a" }, { hostId: "h2", path: "/w/b" }, { hostId: "h1", path: "~/w" }, { hostId: "", path: "/x" }, "junk"],
    });
    await expect(store.get()).resolves.toEqual({ directories: [], expanded: [], shownWorktrees: [{ hostId: "h1", path: "/w/a" }, { hostId: "h2", path: "/w/b" }] });
    await store.removeHost("h2");
    await expect(new SidebarProjectStore({ dataDirectory }).get()).resolves.toEqual({ directories: [], expanded: [], shownWorktrees: [{ hostId: "h1", path: "/w/a" }] });
    await store.removeHost("h1");
    await expect(new SidebarProjectStore({ dataDirectory }).get()).resolves.toEqual({ directories: [], expanded: [] });
  });

  it("keeps folders with their sessions and machine folder names across restarts, and forgets a deleted host's name", async () => {
    const store = new SidebarProjectStore({ dataDirectory });
    await store.save({
      directories: [],
      expanded: ["folder:f1", "host:h2"],
      folders: [{ id: "f1", name: " Example Repo ", items: ["s1", "chat:c1"] }, { id: "f2", name: "Moshi", items: ["s2"] }],
      hostFolderNames: { h1: "我的 Mac", h2: "实验室" },
    });
    const reopened = new SidebarProjectStore({ dataDirectory });
    await expect(reopened.get()).resolves.toEqual({
      directories: [],
      expanded: ["folder:f1", "host:h2"],
      folders: [{ id: "f1", name: "Example Repo", items: ["s1", "chat:c1"] }, { id: "f2", name: "Moshi", items: ["s2"] }],
      hostFolderNames: { h1: "我的 Mac", h2: "实验室" },
    });
    await reopened.removeHost("h2");
    await expect(reopened.get()).resolves.toMatchObject({ expanded: ["folder:f1"], hostFolderNames: { h1: "我的 Mac" } });
  });

  it("keeps a session in one folder only, and drops folders without a name or id", () => {
    expect(sanitizeSidebarProjects({
      directories: [],
      expanded: [],
      folders: [
        { id: "a", name: "A", items: ["s1", "s1", "s2"] },
        { id: "b", name: "B", items: ["s2", "s3", 7] },
        { id: "a", name: "again", items: [] },
        { id: "", name: "no id", items: [] },
        { id: "c", name: "  ", items: [] },
      ],
      hostFolderNames: { h1: "", h2: "ok", "": "x" },
    })).toEqual({
      directories: [],
      expanded: [],
      folders: [{ id: "a", name: "A", items: ["s1", "s2"] }, { id: "b", name: "B", items: ["s3"] }],
      hostFolderNames: { h2: "ok" },
    });
  });

  it("sets a damaged file aside and starts again instead of failing every time", async () => {
    await fs.writeFile(path.join(dataDirectory, "sidebar-projects.json"), "{ not json");
    const store = new SidebarProjectStore({ dataDirectory });
    await expect(store.get()).resolves.toEqual({ directories: [], expanded: [] });
    await expect(fs.readFile(path.join(dataDirectory, "sidebar-projects.json.damaged"), "utf8")).resolves.toBe("{ not json");
  });
});

describe("sanitizeSidebarProjects", () => {
  it("keeps each directory once, with a named host and an absolute or ~ path, and drops the rest", () => {
    expect(sanitizeSidebarProjects({
      directories: [
        { hostId: "h1", path: "/srv/app" },
        { hostId: "h1", path: "/srv/app/" },
        { hostId: "h1", path: "relative/dir" },
        { hostId: "", path: "/x" },
        { hostId: "h1", path: "/bad\npath" },
        { hostId: "h1", path: "~" },
        "nonsense",
      ],
      expanded: ["h1\u0000/srv/app", "h1\u0000/srv/app", 7, "bad\nkey"],
    })).toEqual({
      directories: [{ hostId: "h1", path: "/srv/app" }, { hostId: "h1", path: "~" }],
      expanded: ["h1\u0000/srv/app"],
    });
    expect(() => sanitizeSidebarProjects(null)).toThrow();
  });
});
