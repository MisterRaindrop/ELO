import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readSkillIndex, SkillMarketplaceStore } from "./skill-marketplace-store";

let home: string;
let data: string;
let known: string;
let path: string;
let store: SkillMarketplaceStore;
const github = { name: "Example", kind: "github", source: "owner/repo", enabled: true } as const;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "marketplace-"));
  data = join(home, "profile");
  path = join(data, "agent-hub-skill-marketplaces.json");
  known = join(home, ".claude/plugins/known_marketplaces.json");
  store = new SkillMarketplaceStore(data, home);
});
afterEach(async () => { await rm(home, { force: true, recursive: true }); });

describe("SkillMarketplaceStore", () => {
  it("merges Claude marketplaces with persistent enablement overrides without changing Claude's index", async () => {
    const index = {
      tools: { source: { source: "github", repo: "team/tools" }, installLocation: join(home, "cache"), lastUpdated: "today" },
      local: { source: { source: "directory", path: join(home, "local") } },
      broken: { source: null },
    };
    await mkdir(dirname(known), { recursive: true });
    await writeFile(known, JSON.stringify(index));
    expect(await store.list()).toEqual([
      { id: "tools", name: "tools", kind: "github", source: "team/tools", enabled: true, discovered: true, lastUpdated: "today" },
      { id: "local", name: "local", kind: "directory", source: join(home, "local"), enabled: true, discovered: true },
    ]);
    expect(await readdir(home)).toEqual([".claude"]);
    const toggle = { ...github, id: "tools", name: "tools", source: "team/tools", enabled: false };
    expect(await store.save(toggle)).toMatchObject({ discovered: true, enabled: false });
    await expect(store.save({ ...toggle, source: "changed/repo" })).rejects.toThrow();
    await expect(store.delete({ id: "tools" })).rejects.toThrow();
    expect(await readFile(known, "utf8")).toBe(JSON.stringify(index));
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ schemaVersion: 1, marketplaces: [], disabledIds: ["tools"] });
    index.tools.lastUpdated = "tomorrow";
    await writeFile(known, JSON.stringify(index));
    const restarted = new SkillMarketplaceStore(data, home);
    expect((await restarted.list())[0]).toMatchObject({ id: "tools", enabled: false, lastUpdated: "tomorrow" });
    await restarted.save({ ...toggle, enabled: true });
    expect((await store.list())[0].enabled).toBe(true);
  });

  it.each(["github", "skills.sh"] as const)("requires checkout for manually supplied %s", async kind => {
    await expect(store.save({ ...github, kind })).rejects.toThrow(/directory.*claude plugin marketplace add/);
    expect(await store.list()).toEqual([]);
  });

  it("bounds the open index and refuses symlinks", async () => {
    known = join(home, "index");
    await writeFile(known, '{"ok":true}');
    expect(await readSkillIndex(known)).toEqual({ ok: true });
    if (process.platform !== "win32") {
      await symlink(known, join(home, "alias"));
      expect(await readSkillIndex(join(home, "alias"))).toEqual({});
    }
    await writeFile(known, '{"large":true}' + " ".repeat(4 * 1024 * 1024));
    expect(await readSkillIndex(known)).toEqual({});
  });

  it("serializes concurrent writes, updates by ID and deletes only custom records", async () => {
    const other = new SkillMarketplaceStore(data, home);
    const local = { ...github, kind: "directory" as const, source: "~/local" };
    const [a, b, c] = await Promise.all([
      store.save({ ...local, name: "  First  ", source: "~/first" }),
      other.save({ ...github, name: "Second", kind: "directory", source: "~/repo" }),
      store.save({ ...local, name: "Third", source: "~/third" }),
    ]);
    expect(a).toMatchObject({ name: "First", discovered: false, id: expect.any(String) });
    expect(await other.list()).toEqual([a, b, c]);
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
    const edited = await store.save({ ...local, id: a.id, enabled: false });
    expect(edited).toMatchObject({ id: a.id, name: github.name, source: local.source, enabled: false });
    await other.delete({ id: b.id });
    await expect(store.delete({ id: b.id })).rejects.toThrow();
    await expect(store.save({ ...github, id: b.id })).rejects.toThrow();
    expect(await store.list()).toEqual([edited, c]);
    expect(await readdir(data)).toEqual(["agent-hub-skill-marketplaces.json"]);
    await mkdir(dirname(known), { recursive: true });
    await writeFile(known, "{");
    expect(await store.list()).toEqual([edited, c]);
  });

  it("rejects invalid fields, paths masquerading as repositories and unexpected properties", async () => {
    for (const invalid of [
      { name: " " }, { name: "n".repeat(81) }, { kind: "gitlab" }, { kind: "directory", source: " " },
      { kind: "skills.sh", source: "a".repeat(501) }, { enabled: "true" }, { extra: 1 }, { source: "org/repo/main" },
      { source: "https://github.com.evil.test/a/b" }, { source: "org/.." }, { source: "file:///tmp/x" },
    ]) {
      await expect(store.save({ ...github, ...invalid } as typeof github)).rejects.toThrow();
    }
    expect(await readdir(home)).toEqual([]);
  });

  it("leaves a locked or malformed registry untouched", async () => {
    await mkdir(data);
    await mkdir(path + ".lock");
    await expect(store.save(github)).rejects.toThrow();
    await rm(path + ".lock", { recursive: true });
    await writeFile(path, '{"schemaVersion":2}', { mode: 0o600 });
    await expect(store.save(github)).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe('{"schemaVersion":2}');
  });
});
