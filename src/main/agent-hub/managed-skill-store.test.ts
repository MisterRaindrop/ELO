import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as privateFiles from "../../daemon/agent/private-files";
import { ManagedSkillStore } from "./managed-skill-store";
import { buildSkillCatalog, computeSkillTreeDigest, managedSkillLimits } from "./skill-catalog";

const upstream = { originHostId: "local", originHostName: "Mac", originClient: "agents" as const, originPath: "/skills/tool" };
const files = {
  "SKILL.md": Buffer.from("---\nname: Tool\ndescription: Does work\n---\n\n" + "p".repeat(640)),
  "lib/bin data": Buffer.from([0, 255, 4]),
};
const digest = computeSkillTreeDigest(files);
let dir: string, root: string, path: string, store: ManagedSkillStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "managed-skills-"));
  root = join(dir, "managed-skills");
  path = join(dir, "agent-hub-managed-skills.json");
  store = new ManagedSkillStore(dir);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("ManagedSkillStore", () => {
  it("filters credential files and serializes duplicate adoption under the same lock", async () => {
    const other = new ManagedSkillStore(dir);
    const result = await Promise.allSettled([
      store.adoptFromTree("tool", { ...files, ".env": Buffer.from("token"), "tls.key": Buffer.from("sensitive") }, { upstream }),
      other.adoptFromTree("tool", { "SKILL.md": Buffer.from("different") }, { upstream }),
    ]);
    expect(result.map(item => item.status)).toEqual(["fulfilled", "rejected"]);
    expect((await store.loadAssets())[0].files).toEqual(files);
    expect((await readdir(join(root, "tool"))).sort()).toEqual(["SKILL.md", "lib"]);
    const revision = store.get("tool")!.updatedAt;
    expect(store.get("tool")?.scope).toBe("local");
    await store.updateConfig("tool", { scope: "global" });
    await expect(other.updateTree("tool", files, undefined, revision)).rejects.toThrow(/changed/);
  });

  it("persists a private validated tree, reloads it and updates content, scope and provenance independently", async () => {
    const initial = await store.adoptFromTree("tool", files, { upstream, scope: "global" });
    expect(initial).toMatchObject({ name: "Tool", description: "Does work", digest, scope: "global", previewSnippet: "p".repeat(600) });
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ schemaVersion: 1, skills: [{ slug: "tool", digest }] });
    if (process.platform !== "win32") {
      expect((await lstat(path)).mode & 0o777).toBe(0o600);
      expect((await lstat(join(root, "tool/lib/bin data"))).mode & 0o777).toBe(0o600);
      expect((await lstat(join(root, "tool"))).mode & 0o777).toBe(0o700);
    }
    store = new ManagedSkillStore(dir);
    await store.updateConfig("tool", { scope: "selected", hostIds: ["local", "h", "h"] });
    await store.updateUpstreamStatus("tool", { upstreamUpdateAvailable: true, latestUpstreamVersion: "2", latestUpstreamDigest: digest });
    expect(await store.loadAssets()).toMatchObject([{
      slug: "tool", files, scope: "selected", hostIds: ["local", "h"], remoteSupported: true, digest,
      source: { kind: "managed", upstream: { ...upstream, upstreamUpdateAvailable: true } },
    }]);
    const next = await store.updateTree("tool", { "SKILL.md": Buffer.from("new") }, { version: "2" });
    expect(next.digest).not.toBe(digest);
    expect(next).toMatchObject({ previewSnippet: "new", scope: "selected", hostIds: ["local", "h"], upstream: { version: "2" } });
    expect(store.get("tool")?.upstream.latestUpstreamDigest).toBeUndefined();
    expect(await readdir(join(root, "tool"))).toEqual(["SKILL.md"]);
    const managedSkills = await store.loadAssets();
    expect(await buildSkillCatalog({ managedSkills: [...managedSkills, { ...managedSkills[0], slug: "kb-lookup" }] })).toEqual(managedSkills);
    await store.delete("tool");
    expect(store.list()).toEqual([]);
    expect(await readdir(root)).toEqual([]);
  });

  it("serializes writers across store instances and rolls back failed update and delete commits", async () => {
    const other = new ManagedSkillStore(dir);
    await Promise.all([store.adoptFromTree("tool", files, { upstream }), other.adoptFromTree("other", files, { upstream })]);
    expect(store.list().map(item => item.slug).sort()).toEqual(["other", "tool"]);
    const writer = vi.spyOn(privateFiles, "writePrivateFile").mockImplementation(() => { throw new Error("commit failed"); });
    await expect(store.updateTree("tool", { "SKILL.md": Buffer.from("v2") })).rejects.toThrow("commit failed");
    await expect(store.delete("tool")).rejects.toThrow("commit failed");
    writer.mockRestore();
    expect((await other.loadAssets()).map(item => item.digest)).toEqual([digest, digest]);
    expect((await readdir(root)).sort()).toEqual(["other", "tool"]);
  });

  it("rejects invalid names, reserved skills, unsafe trees and oversized inputs before publishing", async () => {
    for (const slug of ["../escape", "kb-x", "UPPER", "con", ""]) {
      await expect(store.adoptFromTree(slug, files, { upstream })).rejects.toThrow();
    }
    for (const path of ["/absolute", "x/../bad", "bad\\file", "SKILL.md/child"]) {
      await expect(store.adoptFromTree("tool", { ...files, [path]: Buffer.from("") }, { upstream })).rejects.toThrow();
    }
    await expect(store.adoptFromTree("tool", {}, { upstream })).rejects.toThrow("SKILL.md");
    await expect(store.adoptFromTree("tool", { "SKILL.md": Buffer.alloc(managedSkillLimits.bytes + 1) }, { upstream })).rejects.toThrow("byte");
    const many = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [i, Buffer.alloc(0)]));
    await expect(store.adoptFromTree("tool", { ...files, ...many }, { upstream })).rejects.toThrow("file limit");
    await expect(store.adoptFromTree("tool", files, { upstream, scope: "selected" })).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("refuses redirected roots or leaves and never distributes a tampered tree", async () => {
    const other = join(dir, "other");
    await mkdir(other);
    await symlink(other, root);
    await expect(store.adoptFromTree("tool", files, { upstream })).rejects.toThrow();
    await rm(root);
    await store.adoptFromTree("tool", files, { upstream });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await writeFile(join(root, "tool/SKILL.md"), "tampered");
    expect(await store.loadAssets()).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    await rm(join(root, "tool"), { recursive: true });
    await symlink(other, join(root, "tool"));
    await expect(store.updateTree("tool", files)).rejects.toThrow();
    await expect(store.delete("tool")).rejects.toThrow();
    expect(await readdir(other)).toEqual([]);
  });
});
