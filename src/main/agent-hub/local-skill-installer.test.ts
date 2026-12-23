import { createHash } from "node:crypto";
import {
  lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, symlink, writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildBundledPlugins } from "../../../vite.plugins.config";
import { parseFrontMatter, serializeEntry } from "../../../plugins/knowledge/src/knowledge/entries";
import { runGit } from "../../../plugins/knowledge/src/knowledge/git";
import { KB_TOOL_NAMES } from "../../../plugins/knowledge/src/mcp/tools";
import { parsePluginManifest } from "../../shared/plugins/plugin-manifest";
import { buildSkillCatalog, computeSkillTreeDigest, type LocalSkillAsset } from "./skill-catalog";
import { inspectSkills, LocalSkillInstaller } from "./local-skill-installer";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename), symlink: vi.fn(actual.symlink) };
});

const knowledge = resolve(__dirname, "../../../plugins/knowledge");
const pluginKey = "moshi.knowledge";
const builtinSlugs = ["kb-distill", "kb-handover", "kb-lookup", "kb-make-skill", "kb-summary"];
const isWindows = process.platform === "win32";
let home: string;
let canonical: string;
let claude: string;
let ledger: string;
let installer: LocalSkillInstaller;

function fixture(slug = "kb-lookup", version = "v1"): LocalSkillAsset {
  const files = {
    "SKILL.md": Buffer.from(`---\nname: ${slug}\ndescription: Skill\n---\n\nVersion ${version}\n`),
    "references/example.txt": Buffer.from(version),
  };
  return {
    slug, name: "查经验", nameEn: "Look up prior work", description: "查询经验", descriptionEn: "Find prior work",
    source: { kind: "builtin", pluginKey }, requiresTools: [], remoteSupported: true, files,
    digest: computeSkillTreeDigest(files),
  };
}

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function state(asset = fixture()): Promise<string> {
  const [status] = await installer.inspectSkills([asset]);
  return status.state;
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "moshi-local-skills-")));
  canonical = join(home, ".agents", "skills");
  claude = join(home, ".claude", "skills");
  ledger = join(home, ".moshi", "hub-assets", "skills-receipt.json");
  await mkdir(join(home, ".gemini/antigravity-cli"), { recursive: true });
  installer = new LocalSkillInstaller({ homeDir: home, profile: "release", pathEnv: "" });
});

afterEach(async () => {
  vi.mocked(rename).mockReset();
  vi.mocked(symlink).mockReset();
  await rm(home, { recursive: true, force: true });
});

describe.skipIf(isWindows)("local skill installation with POSIX links", () => {
  it("only adds the agy placement with AGY-specific evidence", async () => {
    await rm(join(home, ".gemini/antigravity-cli"), { recursive: true });
    await mkdir(join(home, ".gemini/skills"));
    expect(await installer.installSkill(fixture())).toEqual({ ok: true });
    expect(await readdir(join(home, ".gemini"))).toEqual(["skills"]);
    expect(await state()).toBe("installed");
    await mkdir(join(home, ".gemini/antigravity-cli"));
    expect(await state()).toBe("update_available");
    expect(await installer.installSkill(fixture())).toEqual({ ok: true });
    expect((await lstat(join(home, ".gemini/config/skills/kb-lookup"))).isSymbolicLink()).toBe(true);
  });

  it("preserves original trees and aliases until explicit adoption, including ignored .git content", async () => {
    const upstream = { originHostId: "local", originHostName: "Mac", originClient: "agents" as const, originPath: join(canonical, "tool") };
    const managed = {
      ...fixture("tool"), source: { kind: "managed" as const, upstream }, upstream, scope: "selected" as const, hostIds: ["local"],
    };
    const dir = join(canonical, managed.slug);
    await put(join(dir, "SKILL.md"), "somebody else's content");
    expect(await state(managed)).toBe("modified");
    expect((await installer.installSkill(managed)).ok).toBe(false);
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("somebody else's content");
    for (const [path, content] of Object.entries(managed.files)) await put(join(dir, path), Buffer.from(content).toString());
    await mkdir(claude, { recursive: true });
    await symlink(dir, join(claude, managed.slug));
    await put(join(dir, ".git/config"), "private history");
    const original = (await lstat(dir)).ino;
    expect(await installer.installSkill(managed)).toMatchObject({ ok: true });
    expect(JSON.parse(await readFile(ledger, "utf8")).profiles.release.tool.ownership).toBe("preexisting");
    expect((await lstat(dir)).ino).toBe(original);
    expect(await installer.inspectSkills([managed])).toMatchObject([
      { state: "installed", scope: "selected", hostIds: ["local"], upstream, source: managed.source },
    ]);
    const next = { ...fixture("tool", "v2"), source: { kind: "managed" as const, upstream: { ...upstream, version: "2" } } };
    expect(await installer.installSkill(next)).toMatchObject({ ok: false, needsConfirmation: true });
    expect((await installer.uninstallSkill("tool", { managedOnly: true, force: true })).ok).toBe(true);
    expect(await readFile(join(dir, ".git/config"), "utf8")).toBe("private history");
    expect((await lstat(dir)).ino).toBe(original);
    expect(await readlink(join(claude, "tool"))).toBe(dir);
    await installer.installSkill(managed);
    expect((await installer.installSkill(next, { force: true })).ok).toBe(true);
    expect(JSON.parse(await readFile(ledger, "utf8")).profiles.release.tool.ownership).toBe("adopted_with_consent");
    expect((await installer.uninstallSkill("tool", { managedOnly: true })).ok).toBe(true);
    expect(await state(next)).toBe("not_installed");
  });

  it.each([".claude/skills", ".gemini/config/skills"])("leaves user-owned directories at %s intact", async root => {
    const dir = join(home, root, "tool");
    const upstream = { originHostId: "local", originHostName: "Mac", originClient: "agents" as const, originPath: dir };
    const managed = { ...fixture("tool"), source: { kind: "managed" as const, upstream } };
    for (const [name, content] of Object.entries(managed.files)) await put(join(dir, name), content.toString());
    await put(join(dir, ".git/config"), "history");
    const original = (await lstat(dir)).ino;
    expect((await installer.installSkill(managed)).ok).toBe(true);
    expect(JSON.parse(await readFile(ledger, "utf8")).profiles.release.tool.ownership).toBe("preexisting");
    expect((await installer.uninstallSkill("tool", { force: true, managedOnly: true })).ok).toBe(true);
    expect((await lstat(dir)).ino).toBe(original);
    expect(await readFile(join(dir, ".git/config"), "utf8")).toBe("history");
    await expect(lstat(join(canonical, "tool"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses to take ownership of a different tree substituted while staging", async () => {
    const dir = join(canonical, "tool");
    const upstream = { originHostId: "local", originHostName: "Mac", originClient: "agents" as const, originPath: dir };
    const managed = { ...fixture("tool"), source: { kind: "managed" as const, upstream } };
    await put(join(dir, "SKILL.md"), "original");
    const original = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(symlink).mockImplementationOnce(async (target, path, type) => {
      await original.rename(dir, dir + "-old");
      await put(join(dir, "SKILL.md"), "replacement");
      return original.symlink(target, path, type);
    });
    expect(await installer.installSkill(managed, { force: true })).toMatchObject({ ok: false });
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("replacement");
    await expect(lstat(ledger)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["files", "bytes"])("bounds managed uninstall inspection by %s even without an asset", async limit => {
    const upstream = { originHostId: "local", originHostName: "Mac", originClient: "agents" as const, originPath: "/demo" };
    const original = fixture("demo");
    const managed = { ...original, source: { kind: "managed" as const, upstream },
      files: { ...original.files, ".env": Buffer.from("token"), "tls.key": Buffer.from("private") } };
    expect((await installer.installSkill(managed)).ok).toBe(true);
    const dir = join(canonical, "demo");
    expect((await readdir(dir)).sort()).toEqual(["SKILL.md", "references"]);
    const extra = limit === "files"
      ? Object.fromEntries(Array.from({ length: 200 }, (_, i) => [String(i), Buffer.alloc(0)]))
      : { large: Buffer.alloc(10 * 1024 * 1024) };
    await Promise.all(Object.entries(extra).map(([name, data]) => writeFile(join(dir, name), data)));
    // Even a matching receipt must not bypass the inspection limit.
    const receipt = JSON.parse(await readFile(ledger, "utf8"));
    receipt.profiles.release.demo.contentDigest = computeSkillTreeDigest({ ...original.files, ...extra });
    await writeFile(ledger, JSON.stringify(receipt));
    expect(await installer.uninstallSkill("demo")).toMatchObject({ ok: false, needsConfirmation: true });
    expect((await lstat(dir)).isDirectory()).toBe(true);
  });

  it("installs a canonical tree and relative Claude link with a private profile receipt", async () => {
    const asset = { ...fixture(), requiresWrite: true };
    expect(await state(asset)).toBe("not_installed");
    expect(await installer.installSkill(asset)).toEqual({ ok: true });
    const skill = join(canonical, asset.slug);
    const alias = join(claude, asset.slug);
    expect(await readFile(join(skill, "references/example.txt"), "utf8")).toBe("v1");
    expect(await readlink(alias)).toBe("../../.agents/skills/kb-lookup");
    expect(await realpath(alias)).toBe(skill);
    expect((await lstat(ledger)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(ledger, "utf8"))).toMatchObject({
      schemaVersion: 1,
      profiles: { release: { "kb-lookup": { contentDigest: asset.digest, placements: {
        canonical: { path: skill, mode: "canonical" }, claude: { path: alias, mode: "symlink" },
      } } } },
    });
    const [status] = await inspectSkills([asset], { homeDir: home, profile: "release", writeEnabled: false });
    expect(status).toMatchObject({
      slug: asset.slug, state: "installed", needsWritePermission: true,
      placements: [{ agent: "canonical", ok: true }, { agent: "claude", mode: "symlink", ok: true }, { agent: "agy", mode: "symlink", ok: true }],
    });
    const before = await readFile(ledger, "utf8");
    expect(await installer.installSkill(asset)).toEqual({ ok: true });
    expect(await readFile(ledger, "utf8")).toBe(before);
  });

  it("upgrades a pre-Antigravity receipt and refuses to remove a replaced agy link", async () => {
    const asset = fixture();
    const alias = join(home, ".gemini/config/skills", asset.slug);
    await installer.installSkill(asset);
    const receipt = JSON.parse(await readFile(ledger, "utf8"));
    delete receipt.profiles.release[asset.slug].placements.agy;
    await writeFile(ledger, JSON.stringify(receipt));
    await rm(alias);
    expect(await state(asset)).toBe("update_available");
    expect(await installer.installSkill(asset)).toEqual({ ok: true });
    expect(await realpath(alias)).toBe(join(canonical, asset.slug));
    await rm(alias);
    await symlink(home, alias, "dir");
    expect(await installer.uninstallSkill(asset.slug, { force: true })).toMatchObject({ ok: false });
    expect(await realpath(alias)).toBe(home);
    await rm(alias);
    await symlink(join(canonical, asset.slug), alias, "dir");
    expect(await installer.uninstallSkill(asset.slug)).toEqual({ ok: true });
    await expect(lstat(alias)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([".claude", ".claude/skills"])("uses an absolute link when ~/%s points into dotfiles", async (linkedParent) => {
    const outside = join(home, "dotfiles", "config", "claude");
    await mkdir(outside, { recursive: true });
    const link = join(home, linkedParent);
    await mkdir(dirname(link), { recursive: true });
    await symlink(outside, link, "dir");
    expect(await installer.installSkill(fixture())).toEqual({ ok: true });
    expect(await readlink(join(claude, "kb-lookup"))).toBe(join(canonical, "kb-lookup"));
    expect(await realpath(join(claude, "kb-lookup"))).toBe(join(canonical, "kb-lookup"));
    expect(await state()).toBe("installed");
    expect(await installer.uninstallSkill("kb-lookup")).toEqual({ ok: true });
    expect(await readdir(claude)).toEqual([]);
    expect(await readlink(link)).toBe(outside);
  });

  it("upgrades an unchanged installation and removes the old tree", async () => {
    await installer.installSkill(fixture());
    const updated = fixture("kb-lookup", "v2");
    expect(await state(updated)).toBe("update_available");
    expect(await installer.installSkill(updated)).toEqual({ ok: true });
    expect(await state(updated)).toBe("installed");
    expect(await readFile(join(claude, "kb-lookup", "references/example.txt"), "utf8")).toBe("v2");
    expect(await readdir(canonical)).toEqual(["kb-lookup"]);
    expect(await readdir(claude)).toEqual(["kb-lookup"]);
  });

  it("requires force to replace or remove locally edited content", async () => {
    await installer.installSkill(fixture());
    const file = join(canonical, "kb-lookup", "SKILL.md");
    await writeFile(file, "My edit");
    const confirmation = { ok: false, needsConfirmation: true, confirmationReason: "modified" };
    expect(await state()).toBe("modified");
    expect(await installer.installSkill(fixture())).toMatchObject(confirmation);
    expect(await installer.uninstallSkill("kb-lookup")).toMatchObject(confirmation);
    expect(await readFile(file, "utf8")).toBe("My edit");
    expect(await installer.installSkill(fixture(), { force: true })).toEqual({ ok: true });
    expect(await state()).toBe("installed");
    await writeFile(file, "Another edit");
    expect(await installer.uninstallSkill("kb-lookup", { force: true })).toEqual({ ok: true });
    expect(await state()).toBe("not_installed");
  });

  it.each(["canonical", "claude"])("protects an external directory at the %s destination", async (placement) => {
    const outside = join(placement === "canonical" ? canonical : claude, "kb-lookup", "SKILL.md");
    await put(outside, "Installed by someone else");
    expect(await state()).toBe("conflict");
    expect(await installer.installSkill(fixture(), { force: true })).toMatchObject({ ok: false });
    expect(await installer.uninstallSkill("kb-lookup", { force: true })).toMatchObject({ ok: false });
    expect(await readFile(outside, "utf8")).toBe("Installed by someone else");
    await expect(lstat(ledger)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("verifies link ownership and removes only its own placements and receipt entry", async () => {
    await installer.installSkill(fixture());
    const alias = join(claude, "kb-lookup");
    const outside = join(home, "outside");
    await put(join(outside, "SKILL.md"), "Keep me");
    await rm(alias);
    await symlink(outside, alias, "dir");

    expect(await state()).toBe("conflict");
    expect(await installer.installSkill(fixture(), { force: true })).toMatchObject({ ok: false });
    expect(await installer.uninstallSkill("kb-lookup", { force: true })).toMatchObject({ ok: false });
    expect(await realpath(alias)).toBe(outside);
    await rm(alias);
    await symlink("../../.agents/skills/kb-lookup", alias, "dir");
    await rm(join(canonical, "kb-lookup"), { recursive: true });
    expect(await installer.uninstallSkill("kb-lookup", { force: true })).toMatchObject({ ok: false });
    expect((await lstat(alias)).isSymbolicLink()).toBe(true);
    expect(await installer.installSkill(fixture(), { force: true })).toEqual({ ok: true });
    expect(await installer.uninstallSkill("kb-lookup")).toEqual({ ok: true });
    expect(await readFile(join(outside, "SKILL.md"), "utf8")).toBe("Keep me");
    expect(await readdir(canonical)).toEqual([]);
    expect(await readdir(claude)).toEqual([]);
    expect(await readdir(dirname(ledger))).toEqual([basename(ledger)]);
    expect(JSON.parse(await readFile(ledger, "utf8")).profiles).toEqual({ release: {} });
  });

  it("shares one receipt across profiles and serializes concurrent mutations", async () => {
    const dev = new LocalSkillInstaller({ homeDir: home, profile: "dev" });
    const [releaseInstall, devInstall] = await Promise.all([
      installer.installSkill(fixture()),
      dev.installSkill(fixture("kb-summary")),
    ]);
    expect(releaseInstall).toEqual({ ok: true });
    expect(devInstall).toEqual({ ok: true });
    const [releaseSkill] = await dev.inspectSkills([fixture()]);
    expect(releaseSkill).toMatchObject({ state: "conflict", detail: expect.stringContaining("release") });
    expect(await dev.installSkill(fixture(), { force: true })).toMatchObject({ ok: false });
    expect(await dev.uninstallSkill("kb-lookup", { force: true })).toMatchObject({ ok: false });
    await dev.uninstallSkill("kb-summary");
    expect(await state()).toBe("installed");
    expect(JSON.parse(await readFile(ledger, "utf8")).profiles).toMatchObject({ release: { "kb-lookup": {} }, dev: {} });
  });

  it("rolls back both directories if the receipt cannot be atomically published", async () => {
    const current = fixture();
    const updated = fixture("kb-lookup", "v2");
    await installer.installSkill(current);
    const original = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const before = await readFile(ledger, "utf8");
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (to === ledger) throw new Error("Receipt rename failed");
      return original.rename(from, to);
    });
    expect(await installer.installSkill(updated)).toMatchObject({ ok: false, message: "Receipt rename failed" });
    expect(await state(current)).toBe("installed");
    expect(await readFile(join(claude, current.slug, "references/example.txt"), "utf8")).toBe("v1");
    expect(await installer.uninstallSkill(current.slug)).toMatchObject({ ok: false, message: "Receipt rename failed" });
    expect(await state(current)).toBe("installed");
    expect(await readFile(ledger, "utf8")).toBe(before);
    expect(await readdir(canonical)).toEqual([current.slug]);
    expect(await readdir(claude)).toEqual([current.slug]);
    expect(await readdir(dirname(ledger))).toEqual([basename(ledger)]);
  });

  it("restores the old installation when publishing the staged Claude link fails", async () => {
    const current = fixture();
    await installer.installSkill(current);
    const original = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (to === join(claude, current.slug) && basename(String(from)).startsWith(".staging-")) {
        throw new Error("Claude link rename failed");
      }
      return original.rename(from, to);
    });
    expect(await installer.installSkill(fixture(current.slug, "v2"))).toMatchObject({ ok: false, message: "Claude link rename failed" });
    expect(await state(current)).toBe("installed");
    expect(await readdir(canonical)).toEqual([current.slug]);
    expect(await readdir(claude)).toEqual([current.slug]);
  });

  it("syncs only missing and updatable skills and refuses a corrupt receipt", async () => {
    await installer.installSkill(fixture());
    await installer.installSkill(fixture("kb-distill"));
    await put(join(canonical, "kb-distill", "SKILL.md"), "my edit");
    await put(join(claude, "kb-handover", "SKILL.md"), "external");
    const assets = [fixture("kb-summary"), fixture("kb-lookup", "v2"), fixture("kb-distill"), fixture("kb-handover")];
    expect(await installer.syncAllEligible(assets)).toEqual([
      { slug: "kb-summary", ok: true }, { slug: "kb-lookup", ok: true },
    ]);
    expect((await installer.inspectSkills(assets)).map(({ state }) => state)).toEqual([
      "installed", "installed", "modified", "conflict",
    ]);
    await writeFile(ledger, "broken");
    expect(await state(assets[0])).toBe("conflict");
    expect(await installer.installSkill(fixture("kb-make-skill"))).toMatchObject({ ok: false });
    expect(await readFile(ledger, "utf8")).toBe("broken");
  });
});

it.each(["EPERM", "EACCES"])("falls back to a tracked Claude copy on Windows %s", async (code) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  vi.mocked(symlink).mockRejectedValue(Object.assign(new Error("Symlinks unavailable"), { code }));
  try {
    const asset = fixture();
    expect(await installer.installSkill(asset)).toEqual({ ok: true });
    expect((await lstat(join(claude, asset.slug))).isDirectory()).toBe(true);
    expect((await installer.inspectSkills([asset]))[0]).toMatchObject({
      state: "installed", placements: [{ ok: true }, { mode: "copy", ok: true }, { agent: "agy", mode: "copy", ok: true }],
    });
    expect(JSON.parse(await readFile(ledger, "utf8")).profiles.release[asset.slug].placements.claude.mode).toBe("copy");
    const updated = fixture(asset.slug, "v2");
    expect(await state(updated)).toBe("update_available");
    expect(await installer.installSkill(updated)).toEqual({ ok: true });
    expect(await readFile(join(claude, asset.slug, "references/example.txt"), "utf8")).toBe("v2");
    await put(join(claude, asset.slug, "SKILL.md"), "Changed copy");
    expect(await state(updated)).toBe("modified");
    expect(await installer.uninstallSkill(asset.slug)).toMatchObject({ needsConfirmation: true });
    expect(await installer.uninstallSkill(asset.slug, { force: true })).toEqual({ ok: true });
    expect(await readdir(claude)).toEqual([]);
    expect(await readdir(canonical)).toEqual([]);
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

describe("skill catalog and plugin packaging", () => {
  const plugins = { enabledKeys: () => [pluginKey], enabledRoot: () => knowledge };

  it("matches the actual manifest, slug frontmatter, and exact remote tool policies", async () => {
    const parsed = parsePluginManifest(JSON.parse(await readFile(join(knowledge, "moshi-plugin.json"), "utf8")));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(Object.fromEntries(parsed.manifest.contributes.mcpTools.map(({ name, remote }) => [name, remote]))).toEqual({
      kb_index: "read", kb_search_knowledge: "read", kb_read_entry: "read", kb_search: "read",
      kb_list_sessions: "read", kb_read_session: "read", kb_list_documents: "read", kb_get_document: "read",
      kb_propose_entry: "write", kb_save_document: "write", kb_generate_report: "never",
    });
    expect((await readdir(join(knowledge, "skills"))).sort()).toEqual(builtinSlugs);
    const assets = await buildSkillCatalog({ plugins });
    expect(assets.map(({ slug }) => slug)).toEqual(builtinSlugs);
    expect(assets.map(({ requiresTools }) => requiresTools)).toEqual([
      ["kb_propose_entry"], ["kb_save_document", "kb_get_document"],
      ["kb_index", "kb_search_knowledge", "kb_read_entry", "kb_search"],
      ["kb_propose_entry"], ["kb_generate_report", "kb_list_sessions"],
    ]);
    for (const asset of assets) {
      const { meta, body } = parseFrontMatter(Buffer.from(asset.files["SKILL.md"]).toString());
      expect(meta).toMatchObject({ name: asset.slug, description: expect.stringMatching(/\p{Script=Han}/u) });
      expect(asset.nameEn).toMatch(/[A-Za-z]/u);
      expect(asset.descriptionEn).toMatch(/[A-Za-z]/u);
      expect(asset.remoteSupported).toBe(asset.slug !== "kb-summary");
      for (const tool of body.match(/kb_[a-z_]+/gu) ?? []) expect(KB_TOOL_NAMES).toContain(tool);
    }
    expect(await buildSkillCatalog({ plugins: { ...plugins, enabledKeys: () => [] } })).toEqual([]);
  });

  it("converts approved flat and repository-native entries into distinct skill trees", async () => {
    const directory = join(home, "repo", "skills");
    await put(join(directory, "kb-lookup", "SKILL.md"), serializeEntry({
      id: "skills/kb-lookup", path: "skills/kb-lookup/SKILL.md", name: "自定义查经验", title: "查数据",
      description: "用于查数据", kind: "skill", status: "active", created: 0, updated: 0,
      hosts: [], tags: [], sources: [], body: "# Verify the result",
    }));
    await put(join(directory, "Deploy Démo.md"), "---\nname: Deploy demo\nkind: skill\nstatus: approved\n---\n\n# Deploy");
    await put(join(directory, "Deploy Demo.md"), "---\nname: Deploy demo two\nkind: skill\nstatus: active\n---\n\n# Deploy again");
    await put(join(directory, "ignored.md"), "---\nkind: skill\nstatus: pending\n---\n\nDraft");
    await put(join(directory, "rejected", "SKILL.md"), "---\nkind: skill\nstatus: rejected\n---\n\nRejected");
    await put(join(directory, "工作总结.md"), "---\ntitle: 总结工作\nstatus: approved\n---\n\n# 总结");
    const assets = await buildSkillCatalog({ plugins, knowledgeSkillsDir: directory });
    expect(assets).toHaveLength(9);
    const custom = assets.filter((asset) => asset.source.kind === "kb-entry");
    expect(new Set(assets.map(({ slug }) => slug)).size).toBe(assets.length);
    expect(custom.map(({ slug }) => slug)).toEqual([
      "custom-kb-lookup", "deploy-demo", expect.stringMatching(/^deploy-demo-[a-f0-9]{12}$/u),
      expect.stringMatching(/^skill-[a-f0-9]{12}$/u),
    ]);
    const { source, slug, files } = custom[0];
    expect(source).toEqual({ kind: "kb-entry", entryId: "skills/kb-lookup" });
    expect(parseFrontMatter(Buffer.from(files["SKILL.md"]).toString())).toEqual({
      meta: { name: slug, description: "用于查数据", keywords: [] }, body: "\n# Verify the result\n",
    });
    expect(await buildSkillCatalog({ plugins, knowledgeSkillsDir: directory })).toEqual(assets);
  });

  it("uses committed approvals for a Git-backed knowledge repository", async () => {
    const repo = join(home, "knowledge");
    const skills = join(repo, "skills");
    const entry = join(skills, "reviewed", "SKILL.md");
    const frontmatter = "---\nname: reviewed\nkind: skill\nstatus: active\n---\n\n";
    await put(entry, `${frontmatter}Approved body\n`);
    await runGit(repo, ["init", "--quiet"]);
    expect(await buildSkillCatalog({ knowledgeSkillsDir: skills })).toEqual([]);
    await runGit(repo, ["add", "--", "skills"]);
    await runGit(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--quiet", "-m", "Approve review"]);
    await put(entry, `${frontmatter}Uncommitted edit\n`);
    await put(join(skills, "unreviewed", "SKILL.md"), `${frontmatter}Uncommitted draft\n`);
    await runGit(repo, ["add", "--", "skills"]);
    const assets = await buildSkillCatalog({ knowledgeSkillsDir: skills });
    expect(assets.map(({ slug }) => slug)).toEqual(["reviewed"]);
    expect(Buffer.from(assets[0].files["SKILL.md"]).toString()).toContain("Approved body");
  });

  it("hashes ordered paths and hexadecimal file digests while ignoring repository metadata", () => {
    const hash = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
    const expected = hash(`SKILL.md\0${hash("Root")}ref/b.txt\0${hash("B")}`);
    expect(computeSkillTreeDigest({
      "ref/b.txt": Buffer.from("B"), "SKILL.md": Buffer.from("Root"),
      "ref/.DS_Store": Buffer.from("metadata"), ".git/config": Buffer.from("metadata"),
    })).toBe(expected);
    expect(computeSkillTreeDigest({ "SKILL.md": Buffer.from("Root"), "ref/b.txt": Buffer.from("B") })).toBe(expected);
    expect(computeSkillTreeDigest({ "SKILL.md": Buffer.from("Root"), "ref/c.txt": Buffer.from("B") })).not.toBe(expected);
  });

  async function writePlugin(skillPath: string): Promise<string> {
    const root = join(home, "plugins", "knowledge");
    const manifest = JSON.parse(await readFile(join(knowledge, "moshi-plugin.json"), "utf8"));
    manifest.contributes.panels = [];
    manifest.contributes.skills = [{ ...manifest.contributes.skills[0], path: skillPath }];
    await put(join(root, "moshi-plugin.json"), JSON.stringify(manifest));
    return root;
  }

  it("packages declared regular files and preserves nested directories", async () => {
    const root = await writePlugin("skills/example");
    await put(join(root, "skills/example/SKILL.md"), "Skill");
    await put(join(root, "skills/example/docs/help.md"), "Help");
    await mkdir(join(root, "skills/example/empty"));
    await buildBundledPlugins(home);
    const output = join(home, "out/plugins/knowledge/skills/example");
    expect(await readFile(join(output, "SKILL.md"), "utf8")).toBe("Skill");
    expect(await readFile(join(output, "docs/help.md"), "utf8")).toBe("Help");
    expect(await readdir(join(output, "empty"))).toEqual([]);
  });

  it.each(["../outside", "skills/missing", "skills/without-skill-md"])("rejects invalid or incomplete bundle path %s", async (path) => {
    const root = await writePlugin(path);
    await mkdir(join(root, "skills/without-skill-md"), { recursive: true });
    await expect(buildBundledPlugins(home)).rejects.toThrow(`cannot bundle skill ${path}`);
  });

  it.skipIf(isWindows)("rejects links escaping the plugin, both in the skill path and inside its tree", async () => {
    const root = await writePlugin("skills/example");
    const outside = join(home, "outside");
    await put(join(outside, "SKILL.md"), "External");
    await mkdir(join(root, "skills"));
    const directory = join(root, "skills/example");
    await symlink(outside, directory, "dir");
    const onWarning = vi.fn();
    const source = { ...plugins, enabledRoot: () => root };
    expect(await buildSkillCatalog({ plugins: source, onWarning })).toEqual([]);
    expect(onWarning).toHaveBeenCalledOnce();
    await expect(buildBundledPlugins(home)).rejects.toThrow("cannot bundle skill skills/example");

    await rm(directory);
    await put(join(directory, "SKILL.md"), "Bundled");
    await symlink(join(outside, "SKILL.md"), join(directory, "external.md"));
    expect(await buildSkillCatalog({ plugins: source })).toEqual([]);
    await expect(buildBundledPlugins(home)).rejects.toThrow("cannot bundle skill skills/example");
  });
});
