import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteCommandRunner } from "../remote";
import { ManagedSkillStore } from "./managed-skill-store";
import { packSkillTarGz } from "./remote-skill-installer";
import { computeSkillTreeDigest, managedSkillLimits } from "./skill-catalog";
import {
  candidateUpstream, checkManagedSkillUpdates, findUpstream, markDiscoveredSkills, pullRemoteSkillTree, readLocalSkillTree,
  scanLocalSkills, scanRemoteSkills,
} from "./skill-discovery";

const host: HostRecord = {
  id: "linux", displayName: "Build", address: "host", username: "dev", sshPort: 22,
  authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
};
let home: string;
const runner: RemoteCommandRunner = {
  async run(_, argv, options) {
    const result = await promisify(execFile)(argv[0], argv.slice(1), {
      env: { HOME: home, PATH: "/usr/bin:/bin" }, timeout: options?.timeoutMs,
    });
    return { ...result, exitCode: 0 };
  },
};
const markdown = "---\nname: 'Skill name'\ndescription: >-\n  More than\n  one line\n---\n\nSome text";
const files = {
  "SKILL.md": Buffer.from(markdown), "sub/a $b": Buffer.from([0, 255, 1]),
  "\uE000": Buffer.from("one"), "𐀀": Buffer.from("two"),
};
const digest = computeSkillTreeDigest(files);

async function put(path: string, data: string | Buffer) {
  const file = join(home, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, data);
}

async function plugin(version: string, gitCommitSha: string) {
  const folder = `plugins with 'quotes'/${version}`;
  const installPath = join(home, folder);
  await put(join(folder, "skills/release/SKILL.md"), markdown);
  await put(join(folder, "skills/second/SKILL.md"), "other skill");
  await put(".claude/plugins/installed_plugins.json", JSON.stringify({
    version: 2, plugins: { "tools@market": [{ installPath, version, gitCommitSha }] },
  }));
  await put(".claude/plugins/known_marketplaces.json", JSON.stringify({ market: { installLocation: installPath } }));
  return join(installPath, "skills/release");
}

beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "skill discovery-")); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

describe.skipIf(process.platform === "win32")("cross-CLI skill discovery", () => {
  it("inventories filtered files identically on both hosts and discovers AGY CLI and versioned roots", async () => {
    const folder = ".gemini/antigravity-cli/skills/private-demo";
    const included = { "SKILL.md": Buffer.from(markdown), "docs/readme": Buffer.from("ok") };
    const excluded = [".env", ".env.dev", ".npmrc", ".netrc", ".pypirc", ".git", "tls.pem", "tls.KEY", "a.pfx",
      "b.p12", "c.jks", "docs/id_rsa.pub", "id_ed25519", "credentials.json", "mySecrets.txt"].sort();
    for (const name of excluded) await put(join(folder, name === ".git" ? ".git/config" : name), "sensitive");
    for (const [name, content] of Object.entries(included)) await put(join(folder, name), content);
    await put(".gemini/skills/shared/SKILL.md", "shared");
    await put(".gemini/skills/versioned/1.2/SKILL.md", "version");
    const expected = { files: Object.keys(included), excludedSensitiveFiles: excluded, digest: computeSkillTreeDigest(included) };
    for (const results of [await scanLocalSkills({ homeDir: home }), await scanRemoteSkills(host, { runner })]) {
      expect(results.find(item => item.slug === "private-demo")).toMatchObject(expected);
      expect(results.find(item => item.slug === "shared")?.originClient).toBe("agy");
      expect(results.find(item => item.slug === "versioned")?.version).toBe("1.2");
    }
    const path = join(home, folder);
    expect((await readLocalSkillTree(path)).files).toEqual(included);
    expect((await pullRemoteSkillTree(host, path, { runner })).files).toEqual(included);
  });

  it("never substitutes a different plugin, marketplace or CLI with the same name or path", async () => {
    await plugin("1", "abc");
    const [item] = await scanLocalSkills({ homeDir: home });
    const store = new ManagedSkillStore(home);
    const record = await store.adoptFromTree("demo", files, { upstream: candidateUpstream(item) });
    expect(findUpstream(record, [{ ...item, pluginId: "other@market" }, { ...item, marketplace: "other" },
      { ...item, originClient: "codex-plugin" }])).toBeUndefined();
    const unverified = { ...record, upstream: { ...record.upstream, marketplace: undefined } };
    const withoutMarket = { ...item, marketplace: undefined };
    expect(findUpstream(unverified, [{ ...withoutMarket, originPath: "/other/demo" }])).toBeUndefined();
    expect(findUpstream(unverified, [withoutMarket])).toEqual(withoutMarket);
    await put(".claude/plugins/installed_plugins.json", "{}");
    await checkManagedSkillUpdates(store, { homeDir: home });
    expect(store.get("demo")?.upstream.upstreamUpdateAvailable).toBe(false);
  });

  it("keeps one candidate per slug and host and ignores system caches and historical versions", async () => {
    for (const path of [
      ".claude/plugins/cache/old/p/1/skills/stale", ".claude/skills/node_modules/hidden",
      ".claude/skills/.trash/removed", ".claude/skills/synced", ".claude/skills/synced/actual",
      ".codex/plugins/cache/third/tools/1.9.0/skills/historical", ".codex/plugins/cache/third/tools/1.10.0/skills/demo",
      ".codex/plugins/cache/third/tools/1.10.0-beta/skills/preview", ".codex/plugins/cache/third/tools/staging/skills/temp",
      ".codex/plugins/cache/third/tools/1.10.0/examples/skills/example", ".codex/plugins/cache/third/tools/.in_use/skills/bad",
      ".codex/plugins/cache/openai-bundled/pkg/1/skills/bundled", ".codex/plugins/cache/openai-primary-runtime/pkg/1/skills/runtime",
      ".codex/plugins/cache/openai-curated-remote/pkg/1/skills/template", ".codex/plugins/cache/.plugin-appserver/pkg/1/skills/internal",
      ".codex/plugins/cache/node_modules/pkg/1/skills/fake", ".codex/skills/.system/builtin", ".codex/skills/demo",
      ".agents/skills/orca-cli", ".agents/skills/.orca-skill-digests/a", ".agents/skills/demo", ".agents/skills/direct",
      ".gemini/config/skills/direct", ".gemini/config/plugins/.git/skills/no", ".gemini/config/skills/kb-private",
    ]) await put(join(path, "SKILL.md"), markdown);
    await symlink(join(home, ".codex/skills/.system/builtin"), join(home, ".claude/skills/alias"));
    const local = await scanLocalSkills({ homeDir: home });
    const remote = await scanRemoteSkills(host, { runner });
    for (const candidates of [local, remote]) {
      expect(candidates.map(c => c.slug).sort()).toEqual(["actual", "demo", "direct", "orca-cli"]);
      expect(candidates.find(c => c.slug === "demo")).toMatchObject({
        originClient: "codex-plugin", pluginId: "tools@third", marketplace: "third", version: "1.10.0",
      });
      expect(candidates.find(c => c.slug === "direct")?.originClient).toBe("agy");
    }
    expect(markDiscoveredSkills([...local, ...remote], {})).toHaveLength(8);
  });

  it("prefers active indexed Codex installs over newer inactive caches on both hosts", async () => {
    const plugin = ".codex/plugins/cache/acme/tools";
    await put(join(plugin, "1.0/skills/active/SKILL.md"), markdown);
    await put(join(plugin, "2.0/skills/inactive/SKILL.md"), markdown);
    await put(".codex/plugins/installed_plugins.json", JSON.stringify({ plugins: {
      "tools@acme": [{ version: "1.0", installPath: join(home, plugin, "1.0") }],
      "other@acme": [{ enabled: false, installPath: join(home, plugin, "2.0") }],
    } }));
    for (const results of [await scanLocalSkills({ homeDir: home }), await scanRemoteSkills(host, { runner })]) {
      expect(results).toMatchObject([{ slug: "active", originClient: "codex-plugin", version: "1.0", pluginId: "tools@acme" }]);
    }
  });

  it("excludes generated and hidden subdirectories from both preview digests and imported trees", async () => {
    const folder = ".codex/skills/demo";
    await put(join(folder, "SKILL.md"), markdown);
    await put(join(folder, ".trash/stale"), "stale");
    await put(join(folder, "scripts/node_modules/dependency/file"), "ignored");
    await truncate(join(home, folder, "scripts/node_modules/dependency/file"), managedSkillLimits.bytes + 1);
    const files = { "SKILL.md": Buffer.from(markdown) };
    const digest = computeSkillTreeDigest(files);
    const path = join(home, folder);
    expect(await scanLocalSkills({ homeDir: home })).toMatchObject([{ slug: "demo", digest }]);
    expect(await scanRemoteSkills(host, { runner })).toMatchObject([{ slug: "demo", digest }]);
    expect(await readLocalSkillTree(path)).toEqual({ files, digest });
    expect(await pullRemoteSkillTree(host, path, { runner })).toEqual({ files, digest });
  });

  it("reads only local manifest sources, constrains traversal and supports both conventional marketplace layouts", async () => {
    await put("repo/.claude-plugin/marketplace.json", JSON.stringify({ plugins: [
      { name: "pkg", source: "./modules/tool", version: "2.0", skills: ["./commands/explicit", "../../outside"] },
      { name: "bad", source: "../outside" }, { name: "hidden", source: "./.staging" },
      { name: "link", source: "./symlink" }, { name: "network", source: { source: "github", repo: "org/remote" } },
    ] }));
    for (const folder of [
      "repo/modules/tool/skills/one", "repo/modules/tool/commands/explicit", "repo/skills/top",
      "repo/plugins/undeclared/skills/old", "repo/.staging/skills/unready", "outside/skills/escape",
      "layout/plugins/team/skills/two", "layout/skills/three", "layout/node_modules/fake/skills/no",
    ]) await put(join(folder, "SKILL.md"), markdown);
    await symlink(join(home, "outside"), join(home, "repo/symlink"));
    await symlink(join(home, "outside/skills/escape"), join(home, "layout/skills/link"));
    await put(".claude/plugins/known_marketplaces.json", JSON.stringify({
      local: { source: { source: "directory", path: join(home, "repo") } },
      cached: { source: { source: "github", repo: "team/tools" }, installLocation: join(home, "layout") },
    }));
    const results = await scanLocalSkills({ homeDir: home });
    expect(results.map(c => c.slug).sort()).toEqual(["explicit", "one", "three", "top", "two"]);
    expect(results.find(c => c.slug === "one")).toMatchObject({
      marketplace: "local", originClient: "claude-plugin", pluginId: "pkg@local", version: "2.0",
    });
    expect(results.find(c => c.slug === "two")).toMatchObject({ marketplace: "cached", pluginId: "team@cached" });
    expect(await scanLocalSkills({ homeDir: home, marketplaces: [] })).toEqual([]);
  });

  it("finds the same safe trees and metadata on both hosts, preferring plugin and CLI aliases by realpath", async () => {
    for (const [path, data] of Object.entries(files)) await put("outside/repo/" + path, data);
    for (const path of [
      ".claude/skills/synced/nested", ".codex/skills/code", ".gemini/config/skills/agy",
      ".agents/skills/locked", ".codex/plugins/cache/vendor/name/1.2.3/skills/cplugin",
      ".gemini/config/plugins/dev/skills/gplugin", ".claude/skills/.trash/deleted",
      ".codex/skills/.system/helper", ".codex/plugins/cache/.hidden/skills/wrong",
      ".agents/skills/kb-lookup", ".agents/skills/approved", ".agents/skills/bad", ".agents/skills/big",
    ]) await put(join(path, "SKILL.md"), markdown);
    await put(".agents/.skill-lock.json", JSON.stringify({ skills: { locked: { source: "org/repo" } } }));
    const release = await plugin("1.4.1", "abc");
    await symlink(release, join(home, ".claude/skills/alias"));
    await symlink(join(home, "outside/repo"), join(home, ".claude/skills/vector-test"));
    await symlink(join(home, "outside/repo"), join(home, ".agents/skills/dup"));
    await symlink(join(home, "outside/repo"), join(home, ".agents/skills/bad/unsafe"));
    await truncate(join(home, ".agents/skills/big/SKILL.md"), managedSkillLimits.bytes + 1);
    const before = (await readdir(home, { recursive: true })).sort();
    const options = {
      managedSkills: [{ slug: "vector-test", digest }, { slug: "locked", digest: "0".repeat(64) }],
      excludedSlugs: new Set(["approved"]),
    };
    const local = await scanLocalSkills({ homeDir: home, hostName: "Mac", ...options });
    const remote = await scanRemoteSkills(host, { runner, ...options });
    for (const candidates of [local, remote]) {
      expect(Object.fromEntries(candidates.map(item => [item.slug, item.originClient]))).toEqual({
        "vector-test": "claude", nested: "claude", code: "codex", agy: "agy", locked: "agents",
        release: "claude-plugin", second: "claude-plugin", cplugin: "codex-plugin", gplugin: "agy-plugin",
      });
      expect(candidates.find(item => item.slug === "vector-test")).toMatchObject({
        name: "Skill name", description: "More than one line", previewSnippet: "Some text",
        digest, alreadyManaged: true, differsFromManaged: false,
      });
      expect(candidates.find(item => item.slug === "locked")).toMatchObject({
        lockSource: "org/repo", alreadyManaged: true, differsFromManaged: true,
      });
      expect(candidates.find(item => item.slug === "release")).toMatchObject({
        originPath: release, marketplace: "market", pluginId: "tools@market", version: "1.4.1", gitCommitSha: "abc",
      });
    }
    expect(remote.every(item => item.hostId === host.id && item.hostName === host.displayName &&
      item.candidateId === `linux:${item.originClient}:${item.originPath}`)).toBe(true);
    const tree = await pullRemoteSkillTree(host, join(home, ".claude/skills/vector-test"), { runner });
    expect(tree).toEqual({ files, digest });
    await expect(pullRemoteSkillTree(host, "~/.agents/skills/bad", { runner })).rejects.toThrow();
    await expect(pullRemoteSkillTree(host, "~/.agents/skills/big", { runner })).rejects.toThrow();
    await expect(pullRemoteSkillTree(host, home + "/../escape", { runner })).rejects.toThrow();
    expect((await readdir(home, { recursive: true })).sort()).toEqual(before);
  });

  it("tolerates unavailable Python and times out stalled reads, while rejecting bogus pull data", async () => {
    const missing = { run: vi.fn(async () => ({ exitCode: 127, stdout: "", stderr: "missing python" })) };
    expect(await scanRemoteSkills(host, { runner: missing })).toEqual([]);
    expect(await scanRemoteSkills(host, { runner: { run: () => new Promise(() => {}) }, timeoutMs: 10 })).toEqual([]);
    const fake = { run: async () => ({ exitCode: 0, stdout: digest + " YWJj", stderr: "" }) };
    await expect(pullRemoteSkillTree(host, "/opt/skill", { runner: fake })).rejects.toThrow();
  });

  it("revalidates archive paths, entry types and digests even if the remote reader is untrusted", async () => {
    const tar = gunzipSync(packSkillTarGz({ "00000000": Buffer.from("data"), "SKILL.md": Buffer.from("tree") }));
    const pull = (bytes: Buffer) => pullRemoteSkillTree(host, "/opt/skill", {
      runner: { run: async () => ({ exitCode: 0, stdout: digest + " " + gzipSync(bytes).toString("base64"), stderr: "" }) },
    });
    await expect(pull(tar)).rejects.toThrow("digest mismatch");
    const link = Buffer.from(tar);
    link.write("2", 156);
    await expect(pull(link)).rejects.toThrow("Invalid remote skill archive");
    tar.write("../other", 0);
    tar.fill(32, 148, 156);
    const sum = tar.subarray(0, 512).reduce((total, byte) => total + byte, 0);
    tar.write(sum.toString(8).padStart(6, "0") + "\0", 148);
    await expect(pull(tar)).rejects.toThrow("Invalid skill path");
  });

  it("detects relocated plugin versions and commit-only changes, clears flags, and survives an offline CLI", async () => {
    const store = new ManagedSkillStore(home);
    await plugin("1", "abc");
    const original = (await scanLocalSkills({ homeDir: home })).find(item => item.slug === "release")!;
    const tree = { "SKILL.md": Buffer.from(markdown) };
    await store.adoptFromTree("renamed", tree, { upstream: candidateUpstream(original) });
    await put("bin/claude", '#!/bin/sh\nprintf "%s" "$*" > "$HOME/args"\nexit 1\n');
    await chmod(join(home, "bin/claude"), 0o700);
    await plugin("1", "def");
    await checkManagedSkillUpdates(store, { homeDir: home, refreshMarketplaces: true, pathEnv: join(home, "bin") });
    expect(await readFile(join(home, "args"), "utf8")).toBe("plugin marketplace update");
    expect(store.get("renamed")?.upstream.upstreamUpdateAvailable).toBe(true);
    await plugin("2", "abc");
    await checkManagedSkillUpdates(store, { homeDir: home });
    expect(store.get("renamed")?.upstream).toMatchObject({
      version: "1", latestUpstreamVersion: "2", upstreamUpdateAvailable: true, latestUpstreamDigest: original.digest,
    });
    await plugin("1", "abc");
    await checkManagedSkillUpdates(store, { homeDir: home });
    expect(store.get("renamed")?.upstream).toMatchObject({ upstreamUpdateAvailable: false });
    expect(store.get("renamed")?.upstream.latestUpstreamVersion).toBeUndefined();
    expect(store.get("renamed")?.upstream.latestUpstreamDigest).toBeUndefined();
  });

  it("re-reads local paths and uses only the recorded host for cached remote comparisons", async () => {
    await put(".codex/skills/demo/SKILL.md", "same");
    const [source] = await scanRemoteSkills(host, { runner });
    const store = new ManagedSkillStore(home);
    const tree = { "SKILL.md": Buffer.from("same") };
    await store.adoptFromTree("demo", tree, { upstream: candidateUpstream(source) });
    await store.adoptFromTree("local-copy", tree, { upstream: { ...candidateUpstream(source), originHostId: "local" } });
    await put(".codex/skills/demo/SKILL.md", "change");
    await checkManagedSkillUpdates(store, { homeDir: home, remoteCandidates: [source] });
    expect(store.get("demo")?.upstream.upstreamUpdateAvailable).toBe(false);
    expect(store.get("local-copy")?.upstream.upstreamUpdateAvailable).toBe(true);
    await checkManagedSkillUpdates(store, { homeDir: home, remoteCandidates: await scanRemoteSkills(host, { runner }) });
    expect(store.get("demo")?.upstream.upstreamUpdateAvailable).toBe(true);
  });
});
