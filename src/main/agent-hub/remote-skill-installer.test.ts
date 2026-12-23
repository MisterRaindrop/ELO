import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { serializeRemoteArgv } from "../providers/ccmux/ssh-runner";
import type { RemoteCommandResult, RemoteCommandRunner } from "../remote";
import {
  inspectRemoteSkills, installRemoteSkill, packSkillTarGz, REMOTE_SKILL_MAX_BYTES, REMOTE_SKILL_MAX_FILES, uninstallRemoteSkill,
} from "./remote-skill-installer";
import { computeSkillTreeDigest, type LocalSkillAsset, type SkillTree } from "./skill-catalog";

const host: HostRecord = {
  id: "linux", displayName: "Remote Linux", address: "linux.example", sshPort: 22,
  username: "dev", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
};
const profile = "stable";
const installed = { ok: true };
const markdown = Buffer.from("# Test skill\n");
const basicTree = { "SKILL.md": markdown };

function asset(slug = "test-skill", files: SkillTree = basicTree): LocalSkillAsset {
  return {
    slug, name: "Test", nameEn: "Test", description: "A test skill", descriptionEn: "A test skill",
    remoteSupported: true, source: { kind: "builtin", pluginKey: "example" }, requiresTools: [],
    files, digest: computeSkillTreeDigest(files),
  };
}

function execute(argv: readonly string[], home: string, stdin?: string): Promise<RemoteCommandResult> {
  return new Promise((resolve, reject) => {
    // Exercise POSIX argv quoting in the same way as the SSH runner.
    const command = serializeRemoteArgv(["/bin/sh", ...argv.slice(1)]);
    const child = execFile("/bin/sh", ["-c", command], {
      env: { HOME: home, PATH: "/usr/bin:/bin" }, timeout: 8_000,
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ stdout, stderr, exitCode: Number(error?.code ?? 0) });
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin);
  });
}

describe("packSkillTarGz", () => {
  it.each([".git/config", "docs/.git", "docs/.DS_Store", ".env", "sub/x.key", "credentials.json"])(
    "omits %j from digests and tar archives", path => {
      const input = { ...basicTree, [path]: Buffer.from("secret marker") };
      expect(computeSkillTreeDigest(input)).toBe(computeSkillTreeDigest(basicTree));
      expect(packSkillTarGz(input)).toEqual(packSkillTarGz(basicTree));
    },
  );

  it.each(["../escape", "a/../b", "/absolute", "a\\b", "a\nb"])(
    "rejects the unsafe path %j",
    (path) => expect(() => packSkillTarGz({ ...basicTree, [path]: Buffer.alloc(0) })).toThrow(/path/u),
  );

  it("requires a root SKILL.md and rejects file/directory collisions", () => {
    expect(() => packSkillTarGz({})).toThrow(/SKILL.md/u);
    expect(() => packSkillTarGz({ "sub/SKILL.md": markdown })).toThrow(/SKILL.md/u);
    expect(() => packSkillTarGz({ ...basicTree, "SKILL.md/a": markdown })).toThrow(/directory/u);
  });

  it("enforces the inclusive byte and file limits", () => {
    expect(() => packSkillTarGz({ "SKILL.md": Buffer.alloc(REMOTE_SKILL_MAX_BYTES + 1) })).toThrow(/byte limit/u);
    const files = Object.fromEntries(Array.from({ length: REMOTE_SKILL_MAX_FILES }, (_, i) => [`file-${i}`, Buffer.alloc(0)]));
    expect(() => packSkillTarGz({ ...basicTree, ...files })).toThrow(/file limit/u);
    delete files["file-0"];
    expect(packSkillTarGz({ ...files, "SKILL.md": Buffer.alloc(REMOTE_SKILL_MAX_BYTES) })).toBeInstanceOf(Buffer);
  });

  it("rejects paths over 255 UTF-8 bytes and names outside the ustar fields", () => {
    expect(() => packSkillTarGz({ ...basicTree, ["a/".repeat(125) + "资料"]: markdown })).toThrow(/path/u);
    expect(() => packSkillTarGz({ ...basicTree, ["文".repeat(34)]: markdown })).toThrow(/ustar/u);
  });

  it("writes deterministic ustar headers, modes, prefix fields and zero end blocks", () => {
    const prefix = "a".repeat(80) + "/" + "b".repeat(74);
    const name = "c".repeat(99);
    const long = `${prefix}/${name}`;
    const archive = packSkillTarGz({ [long]: Buffer.alloc(0), ...basicTree });
    expect(archive.equals(packSkillTarGz({ ...basicTree, [long]: Buffer.alloc(0) }))).toBe(true);
    expect(archive.subarray(4, 8)).toEqual(Buffer.alloc(4));
    const tar = gunzipSync(archive);
    const offsets = [0, 512, 1024, 2048];
    const entries = offsets.map((offset) => tar.subarray(offset, offset + 512));
    const read = (header: Buffer, offset: number, size: number) => header.subarray(offset, offset + size).toString().replace(/\0.*$/su, "");
    expect(entries.map((header) => read(header, 156, 1))).toEqual(["5", "5", "0", "0"]);
    expect(entries.map((header) => read(header, 100, 8))).toEqual(["0000755", "0000755", "0000644", "0000644"]);
    expect(read(entries[3], 0, 100)).toBe(name);
    expect(read(entries[3], 345, 155)).toBe(prefix);
    for (const header of entries) {
      expect(header.subarray(257, 265).toString()).toBe("ustar\0" + "00");
      expect(read(header, 108, 8)).toBe("0000000");
      expect(read(header, 116, 8)).toBe("0000000");
      expect(read(header, 136, 12)).toBe("00000000000");
      const checksum = Buffer.from(header).fill(0x20, 148, 156).reduce((sum, byte) => sum + byte, 0);
      expect(parseInt(read(header, 148, 8), 8)).toBe(checksum);
    }
    expect(tar.subarray(2560)).toEqual(Buffer.alloc(1024));
  });
});

describe.skipIf(process.platform === "win32")("remote skills through POSIX sh", () => {
  let scratch: string;
  let home: string;
  const canonical = (slug = "test-skill") => join(home, ".agents", "skills", slug);
  const claude = (slug = "test-skill") => join(home, ".claude", "skills", slug);
  const receipt = () => join(home, ".moshi", "hub-assets", "skills-receipt.json");

  function shellRunner(change?: (argv: string[], stdin: string) => string | Promise<string>) {
    return {
      run: vi.fn<RemoteCommandRunner["run"]>(async (_host, args, options) => {
        expect(args.slice(0, 2)).toEqual(["sh", "-c"]);
        const argv = [...args];
        let stdin = options?.stdin;
        if (stdin !== undefined && change) stdin = await change(argv, stdin);
        return execute(argv, home, stdin);
      }),
    };
  }

  async function write(path: string, content: string | Buffer) {
    await fs.mkdir(dirname(path), { recursive: true });
    await fs.writeFile(path, content);
  }

  async function status(current = asset(), runner = shellRunner()) {
    return (await inspectRemoteSkills(host, [current], { runner, profile })).skills[0];
  }

  beforeEach(async () => {
    scratch = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "moshi-remote-skills-"));
    home = join(scratch, "user's $HOME [test]");
    await fs.mkdir(home);
  });

  afterEach(async () => {
    await fs.rm(scratch, { recursive: true, force: true });
  });

  it("preserves a preexisting remote tree even on forced uninstall until force installation", async () => {
    const options = { runner: shellRunner(), profile };
    const upstream = { originClient: "agents" as const, originHostId: host.id, originHostName: "Linux", originPath: canonical() };
    const managed = { ...asset(), source: { kind: "managed" as const, upstream } };
    await write(join(canonical(), "SKILL.md"), markdown);
    await write(join(canonical(), ".git/config"), "history");
    await write(join(canonical(), ".env"), "private");
    expect(await installRemoteSkill(host, managed, options)).toEqual(installed);
    expect(JSON.parse(await fs.readFile(receipt(), "utf8")).profiles[profile][managed.slug].ownership).toBe("preexisting");
    const next = { ...asset(managed.slug, { "SKILL.md": Buffer.from("next") }), source: managed.source };
    expect(await installRemoteSkill(host, next, options)).toMatchObject({ needsConfirmation: true });
    expect(await uninstallRemoteSkill(host, managed.slug, { ...options, force: true })).toEqual(installed);
    expect(await fs.readFile(join(canonical(), ".git/config"), "utf8")).toBe("history");
    expect(await fs.readFile(join(canonical(), ".env"), "utf8")).toBe("private");
    expect(await installRemoteSkill(host, next, { ...options, force: true })).toEqual(installed);
    expect(JSON.parse(await fs.readFile(receipt(), "utf8")).profiles[profile][managed.slug].ownership).toBe("adopted_with_consent");
    expect(await uninstallRemoteSkill(host, managed.slug, options)).toEqual(installed);
    await expect(fs.lstat(canonical())).rejects.toMatchObject({ code: "ENOENT" });
  }, 20_000);

  it("strips local provenance from old remote receipts without assuming destructive ownership", async () => {
    const options = { runner: shellRunner(), profile };
    const upstream = { originClient: "agents", originHostId: "local", originHostName: "Mac", originPath: "/private/original" };
    const legacy = {
      source: { kind: "managed", upstream }, contentDigest: asset().digest, installedAt: new Date().toISOString(),
      placements: { canonical: { mode: "canonical", path: canonical() }, claude: { mode: "copy", path: claude() } },
    };
    await write(join(canonical(), "SKILL.md"), markdown);
    await write(join(canonical(), ".git/config"), "history");
    await write(receipt(), JSON.stringify({ schemaVersion: 1, profiles: { [profile]: { [asset().slug]: legacy } } }));
    expect(await installRemoteSkill(host, asset("another"), options)).toEqual(installed);
    const raw = await fs.readFile(receipt(), "utf8");
    expect(raw).not.toMatch(/upstream|originHost|private|placements|Mac/);
    expect(JSON.parse(raw).profiles[profile][asset().slug].sourceKind).toBe("managed");
    expect(await uninstallRemoteSkill(host, asset().slug, { ...options, force: true })).toEqual(installed);
    expect(await fs.readFile(join(canonical(), ".git/config"), "utf8")).toBe("history");
  }, 15_000);

  it.each(["bytes", "files"])("bounds remote inspection by %s even with a matching receipt", async limit => {
    const options = { runner: shellRunner(), profile };
    expect(await installRemoteSkill(host, asset(), options)).toEqual(installed);
    const extra = limit === "files"
      ? Object.fromEntries(Array.from({ length: REMOTE_SKILL_MAX_FILES }, (_, i) => [String(i), Buffer.alloc(0)]))
      : { large: Buffer.alloc(REMOTE_SKILL_MAX_BYTES) };
    await Promise.all(Object.entries(extra).map(([name, data]) => write(join(canonical(), name), data)));
    const ledger = JSON.parse(await fs.readFile(receipt(), "utf8"));
    ledger.profiles[profile][asset().slug].contentDigest = computeSkillTreeDigest({ ...basicTree, ...extra });
    await fs.writeFile(receipt(), JSON.stringify(ledger));
    expect((await status()).state).toBe("modified");
    expect(await uninstallRemoteSkill(host, asset().slug, options)).toMatchObject({ needsConfirmation: true });
  }, 15_000);

  it("round-trips managed receipts without kb confirmation and recognizes changed provenance", async () => {
    const runner = shellRunner();
    const upstream = {
      originClient: "claude-plugin" as const, originHostId: "local", originHostName: "Mac", originPath: "/skills/test-skill", version: "1",
    };
    const managed = {
      ...asset(), source: { kind: "managed" as const, upstream }, scope: "selected" as const, hostIds: ["linux"], upstream,
    };
    expect(await installRemoteSkill(host, managed, { runner, profile })).toEqual(installed);
    const raw = await fs.readFile(receipt(), "utf8");
    expect(JSON.parse(raw).profiles[profile][managed.slug]).toEqual({
      sourceKind: "managed", contentDigest: managed.digest, ownership: "created", installedAt: expect.any(String),
    });
    expect(raw).not.toMatch(/upstream|originHost|originPath|pluginId|marketplace|Mac/);
    expect(await status(managed, runner)).toMatchObject({
      state: "installed", scope: "selected", hostIds: ["linux"], source: managed.source, upstream,
    });
    const next = { ...asset("test-skill", { "SKILL.md": Buffer.from("new") }),
      source: { kind: "managed" as const, upstream: { ...upstream, version: "2" } } };
    expect((await status(next, runner)).state).toBe("update_available");
    expect(await installRemoteSkill(host, next, { runner, profile })).toEqual(installed);
    expect(await uninstallRemoteSkill(host, managed.slug, { runner, profile, managedOnly: true })).toEqual(installed);
  }, 20_000);

  it("inspects multiple assets in one call and makes zero writes to a fresh HOME", async () => {
    const runner = shellRunner();
    const custom = { ...asset("custom"), requiresWrite: true, previewSnippet: "preview", proposedBy: "linux" };
    const result = await inspectRemoteSkills(host, [asset(), custom], { runner, profile });
    expect(result.remoteHome).toBe(home);
    expect(result.skills.map(({ state }) => state)).toEqual(["not_installed", "not_installed"]);
    expect(result.skills[1]).toMatchObject({ needsWritePermission: true, previewSnippet: "preview", proposedBy: "linux" });
    expect((await inspectRemoteSkills(host, [custom], { runner: shellRunner(), profile, writeEnabled: true })).skills[0].needsWritePermission).toBe(false);
    expect(runner.run).toHaveBeenCalledTimes(1);
    expect(runner.run.mock.calls[0][2]?.stdin).toBeUndefined();
    expect(await fs.readdir(home)).toEqual([]);
  });

  it("does not create an agy placement on a Gemini-only host", async () => {
    await fs.mkdir(join(home, ".gemini/skills"), { recursive: true });
    const options = { runner: shellRunner(), profile };
    expect(await installRemoteSkill(host, asset(), options)).toEqual(installed);
    expect(await fs.readdir(join(home, ".gemini"))).toEqual(["skills"]);
    expect((await status()).state).toBe("installed");
    await write(join(home, ".gemini/config/mcp_config.json"), "{}");
    expect((await status()).state).toBe("update_available");
    expect(await installRemoteSkill(host, asset(), options)).toEqual(installed);
    expect(await fs.realpath(join(home, ".gemini/config/skills/test-skill"))).toBe(canonical());
  });

  it("installs a nested binary tree and reports the exact catalog digest, including Unicode sort order", async () => {
    const runner = shellRunner();
    await fs.mkdir(join(home, ".gemini/antigravity-cli"), { recursive: true });
    const current = asset("test-skill", {
      "sub/\uE000": Buffer.from("private use"),
      "sub/\u{1F600}": Buffer.from("supplementary"),
      "deep/folder/ file with spaces ' $ % ": Buffer.from([0, 32, 255, 10]),
      "deep/.hidden": Buffer.from("hidden"),
      ...basicTree,
    });
    expect(await installRemoteSkill(host, current, { runner, profile })).toEqual(installed);
    expect(await fs.readlink(claude())).toBe("../../.agents/skills/test-skill");
    expect(await fs.realpath(claude())).toBe(canonical());
    for (const [path, bytes] of Object.entries(current.files)) {
      if (path === "deep/.hidden") await expect(fs.lstat(join(canonical(), path))).rejects.toMatchObject({ code: "ENOENT" });
      else expect(await fs.readFile(join(canonical(), path))).toEqual(bytes);
    }
    expect((await fs.stat(receipt())).mode & 0o777).toBe(0o600);
    expect((await fs.stat(join(home, ".moshi"))).mode & 0o777).toBe(0o700);
    expect((await fs.stat(dirname(receipt()))).mode & 0o777).toBe(0o700);
    const ledger = JSON.parse(await fs.readFile(receipt(), "utf8"));
    expect(ledger).toEqual({
      schemaVersion: 1,
      profiles: { [profile]: { [current.slug]: {
        sourceKind: current.source.kind, contentDigest: computeSkillTreeDigest(current.files), installedAt: expect.any(String),
        ownership: "created",
      } } },
    });
    await write(join(canonical(), "deep/.DS_Store"), "ignored");
    await write(join(canonical(), ".git/config"), "ignored");
    expect(await status(current, runner)).toMatchObject({
      state: "installed", installedAt: ledger.profiles[profile][current.slug].installedAt,
      placements: [
        { agent: "canonical", path: canonical(), mode: "canonical", ok: true },
        { agent: "claude", path: claude(), mode: "symlink", ok: true },
        { agent: "agy", path: join(home, ".gemini/config/skills/test-skill"), mode: "symlink", ok: true },
      ],
    });
    const lastProbe = await runner.run.mock.results.at(-1)?.value;
    const probeLines = lastProbe.stdout.split("\n");
    expect(probeLines[probeLines.indexOf("MOSHI_SKILLS_V1") + 4].split("\t")[4]).toBe(computeSkillTreeDigest(current.files));
    runner.run.mockClear();
    expect(await installRemoteSkill(host, current, { runner, profile })).toEqual(installed);
    expect(runner.run).toHaveBeenCalledTimes(1);
  });

  it("verifies the agy link before uninstalling any remote placement", async () => {
    const options = { runner: shellRunner(), profile };
    await fs.mkdir(join(home, ".gemini/antigravity-cli"), { recursive: true });
    const alias = join(home, ".gemini/config/skills/test-skill");
    expect(await installRemoteSkill(host, asset(), options)).toEqual(installed);
    await fs.unlink(alias);
    await fs.symlink(home, alias);
    expect(await uninstallRemoteSkill(host, "test-skill", { ...options, force: true })).toMatchObject({ ok: false });
    expect(await fs.realpath(alias)).toBe(home);
    await fs.unlink(alias);
    await fs.symlink(canonical(), alias);
    expect(await uninstallRemoteSkill(host, "test-skill", options)).toEqual(installed);
    await expect(fs.lstat(alias)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("uses an absolute target for symlinked Claude skills directories", async () => {
    const linked = join(scratch, "physical claude");
    await fs.mkdir(linked);
    await fs.mkdir(join(home, ".claude"));
    await fs.symlink(linked, join(home, ".claude", "skills"));
    expect(await installRemoteSkill(host, asset(), { runner: shellRunner(), profile })).toEqual(installed);
    expect(await fs.readlink(claude())).toBe(canonical());
    expect(await fs.realpath(claude())).toBe(canonical());
    expect((await status()).state).toBe("installed");
  });

  it("reports clean updates and repairs a missing Claude link", async () => {
    const options = { runner: shellRunner(), profile };
    expect(await installRemoteSkill(host, asset(), options)).toEqual(installed);
    const updated = asset("test-skill", { "SKILL.md": Buffer.from("updated") });
    expect((await status(updated)).state).toBe("update_available");
    await fs.unlink(claude());
    expect(await status()).toMatchObject({ state: "update_available", detail: expect.any(String) });
    expect(await installRemoteSkill(host, updated, options)).toEqual(installed);
    expect(await fs.readFile(join(canonical(), "SKILL.md"), "utf8")).toBe("updated");
    expect((await status(updated)).state).toBe("installed");
  });

  it("requires force for edits or unexpected entries in a managed canonical directory", async () => {
    const options = { runner: shellRunner(), profile };
    expect(await installRemoteSkill(host, asset(), options)).toEqual(installed);
    await fs.writeFile(join(canonical(), "SKILL.md"), "user edit");
    expect((await status()).state).toBe("modified");
    const confirmation = { ok: false, needsConfirmation: true, confirmationReason: "modified" };
    expect(await installRemoteSkill(host, asset(), options)).toMatchObject(confirmation);
    expect(await uninstallRemoteSkill(host, asset().slug, options)).toMatchObject(confirmation);
    expect(await installRemoteSkill(host, asset(), { ...options, force: true })).toEqual(installed);
    await fs.symlink("SKILL.md", join(canonical(), "external-link"));
    expect((await status()).state).toBe("modified");
    expect(await uninstallRemoteSkill(host, asset().slug, { ...options, force: true })).toEqual(installed);
    await expect(fs.lstat(canonical())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses unmanaged skills and unexpected paths even with force", async () => {
    const options = { runner: shellRunner(), profile, force: true };
    await write(join(canonical(), "SKILL.md"), "external");
    expect((await status()).state).toBe("conflict");
    expect(await installRemoteSkill(host, asset(), options)).toMatchObject({ ok: false });
    expect(await uninstallRemoteSkill(host, asset().slug, options)).toMatchObject({ ok: false });
    expect(await fs.readFile(join(canonical(), "SKILL.md"), "utf8")).toBe("external");

    await fs.rm(canonical(), { recursive: true });
    expect(await installRemoteSkill(host, asset(), options)).toEqual(installed);
    await fs.unlink(claude());
    await fs.symlink("external-directory", claude());
    expect((await status()).state).toBe("conflict");
    expect(await installRemoteSkill(host, asset(), options)).toMatchObject({ ok: false });
    expect(await uninstallRemoteSkill(host, asset().slug, options)).toMatchObject({ ok: false });
    expect(await fs.readlink(claude())).toBe("external-directory");
  });

  it("refuses a symlinked receipt and skills owned by another profile", async () => {
    const options = { runner: shellRunner(), profile };
    expect(await installRemoteSkill(host, asset(), options)).toEqual(installed);
    const other = { ...options, profile: "preview", force: true };
    expect((await inspectRemoteSkills(host, [asset()], other)).skills[0].state).toBe("conflict");
    expect(await installRemoteSkill(host, asset(), other)).toMatchObject({ ok: false });
    expect(await uninstallRemoteSkill(host, asset().slug, other)).toMatchObject({ ok: false });
    const outside = join(scratch, "receipt-copy.json");
    await fs.rename(receipt(), outside);
    await fs.symlink(outside, receipt());
    expect((await status()).state).toBe("conflict");
    expect(await uninstallRemoteSkill(host, asset().slug, { ...options, force: true })).toMatchObject({ ok: false });
    expect(await fs.readlink(receipt())).toBe(outside);
  });

  it("requires KB entry confirmation before any SSH calls", async () => {
    const runner = shellRunner();
    const custom: LocalSkillAsset = {
      ...asset("custom"), source: { kind: "kb-entry", entryId: "skills/custom" }, previewSnippet: "Review this content",
    };
    expect(await installRemoteSkill(host, custom, { runner, profile, force: true })).toEqual({
      ok: false, needsConfirmation: true, confirmationReason: "kb_entry_skill", previewSnippet: custom.previewSnippet,
      message: "自定义知识库 Skill 分发到远程主机前需要确认内容。",
    });
    expect(runner.run).not.toHaveBeenCalled();
    expect(await installRemoteSkill(host, custom, { runner, profile, confirmKbEntry: true })).toEqual(installed);
    expect((await status(custom)).state).toBe("installed");
  });

  it("uninstalls only the verified skill and preserves other profiles and skills", async () => {
    const options = { runner: shellRunner(), profile };
    const other = { ...options, profile: "preview" };
    expect(await installRemoteSkill(host, asset(), options)).toEqual(installed);
    expect(await installRemoteSkill(host, asset("other-skill"), options)).toEqual(installed);
    expect(await installRemoteSkill(host, asset("preview-skill"), other)).toEqual(installed);
    expect(await uninstallRemoteSkill(host, asset().slug, options)).toEqual(installed);
    await expect(fs.lstat(canonical())).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(claude())).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readdir(dirname(canonical()))).toEqual(["other-skill", "preview-skill"]);
    expect(await fs.readdir(dirname(claude()))).toEqual(["other-skill", "preview-skill"]);
    expect((await fs.stat(receipt())).mode & 0o777).toBe(0o600);
    const ledger = JSON.parse(await fs.readFile(receipt(), "utf8"));
    expect(Object.keys(ledger.profiles[profile])).toEqual(["other-skill"]);
    expect(Object.keys(ledger.profiles.preview)).toEqual(["preview-skill"]);
    expect((await status()).state).toBe("not_installed");
  });

  it("refuses an unmanaged directory created between inspection and publication", async () => {
    const runner = shellRunner(async (_argv, stdin) => {
      await write(join(canonical(), "SKILL.md"), "created concurrently");
      return stdin;
    });
    expect(await installRemoteSkill(host, asset(), { runner, profile, force: true })).toMatchObject({ ok: false });
    expect(await fs.readFile(join(canonical(), "SKILL.md"), "utf8")).toBe("created concurrently");
    await expect(fs.lstat(claude())).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(receipt())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["altered transfer", "symlink header", "wrong tree digest", "unexpected hidden file"] as const)(
    "rejects %s and leaves the existing installation intact",
    async (tamper) => {
      expect(await installRemoteSkill(host, asset(), { runner: shellRunner(), profile })).toEqual(installed);
      const priorReceipt = await fs.readFile(receipt());
      const updated = asset("test-skill", { "SKILL.md": Buffer.from("replacement") });
      const runner = shellRunner((argv, stdin) => {
        const [json, encoded] = stdin.split("\n");
        let archive: Buffer = Buffer.from(encoded, "base64");
        if (tamper === "unexpected hidden file") {
          // A hidden file would leave the visible content digest unchanged.
          const extra = gunzipSync(packSkillTarGz({ ...basicTree, "Aenv": Buffer.from("private") }));
          const header = extra.subarray(0, 512);
          expect(header.toString("ascii", 0, 4)).toBe("Aenv");
          header.write(".env");
          header.fill(0x20, 148, 156);
          const checksum = header.reduce((sum, byte) => sum + byte, 0);
          header.write(checksum.toString(8).padStart(6, "0") + "  ", 148);
          archive = gzipSync(Buffer.concat([extra.subarray(0, 1024), gunzipSync(archive)]));
        } else if (tamper === "symlink header") {
          const original = gunzipSync(archive);
          const tar = Buffer.concat([original.subarray(0, 512), Buffer.alloc(1024)]);
          tar.write("00000000000", 124);
          tar.write("2", 156);
          tar.write("external", 157);
          tar.fill(0x20, 148, 156);
          const checksum = tar.subarray(0, 512).reduce((sum, byte) => sum + byte, 0);
          tar.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148);
          archive = gzipSync(tar);
        } else {
          archive = packSkillTarGz({ "SKILL.md": Buffer.from("different but valid bytes") });
        }
        if (tamper !== "altered transfer") {
          // Model a malformed producer which authenticates the archive it sent.
          // The listing and extracted tree must still be checked independently.
          argv[10] = createHash("sha256").update(archive).digest("hex");
        }
        return `${json}\n${archive.toString("base64")}\n`;
      });
      expect(await installRemoteSkill(host, updated, { runner, profile })).toEqual({
        ok: false, message: "远端 Skill 安装包未通过完整性校验。",
      });
      expect(await fs.readFile(join(canonical(), "SKILL.md"))).toEqual(markdown);
      expect(await fs.readlink(claude())).toBe("../../.agents/skills/test-skill");
      expect(await fs.readFile(receipt())).toEqual(priorReceipt);
      expect(await fs.readdir(dirname(canonical()))).toEqual(["test-skill"]);
      expect(await fs.readdir(dirname(claude()))).toEqual(["test-skill"]);
    },
  );

  it("rolls back both placements when receipt publication fails", async () => {
    const current = asset();
    expect(await installRemoteSkill(host, current, { runner: shellRunner(), profile })).toEqual(installed);
    const priorReceipt = await fs.readFile(receipt());
    const failing = shellRunner((argv, stdin) => {
      expect(argv[2]).toContain("publishing=yes\nif");
      argv[2] = argv[2].replace("publishing=yes\nif", "publishing=yes\nexit 1\nif");
      return stdin;
    });
    const updated = asset("test-skill", { "SKILL.md": Buffer.from("replacement") });
    expect(await installRemoteSkill(host, updated, { runner: failing, profile })).toMatchObject({ ok: false });
    expect(await uninstallRemoteSkill(host, current.slug, { runner: failing, profile })).toMatchObject({ ok: false });
    expect((await status(current)).state).toBe("installed");
    expect(await fs.readFile(receipt())).toEqual(priorReceipt);
    expect(await fs.readdir(dirname(canonical()))).toEqual(["test-skill"]);
    expect(await fs.readdir(dirname(claude()))).toEqual(["test-skill"]);
  });
});
