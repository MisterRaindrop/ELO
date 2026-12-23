import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { BOT_PACKAGE_MANIFEST_PATH, BOT_PACKAGE_TRANSPORT_PATH, type BotPackageV1 } from "../../../shared/bot-package";
import { packageDigest, packageErrorText, parseBotPackage, readBotPackage, writeBotPackage } from "./bot-package-archive";
import { isPackagePathShape, readTarGzip, writeTarGzip } from "./bot-package-tar";

const bot: BotPackageV1 = {
  schemaVersion: 1, name: "发布检查", purpose: "每天看发布", avatar: { animal: "owl" },
  skills: [{ name: "release-check" }], memory: [{ topic: "", path: "memory/notebook.md" }], schedules: [], exportedAt: "2026-11-20T08:00:00.000Z",
};
const files = [
  { path: "SOUL.md", bytes: Buffer.from("# 发布检查\n\n每天看发布。\n") },
  { path: "skills/release-check/SKILL.md", bytes: Buffer.from("---\nname: release-check\ndescription: 看发布\n---\n\n步骤\n") },
  { path: "memory/notebook.md", bytes: Buffer.from("# 记事本\n\n- 发布在周四\n") },
];

/** A raw tar entry with any name and type, for archives the writer would never make. */
function rawEntry(path: string, bytes: Buffer, type = "0"): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(path, 0, 100, "utf8");
  header.write("0000644\0", 100, "latin1");
  header.write("0000000\0", 108, "latin1");
  header.write("0000000\0", 116, "latin1");
  header.write(`${bytes.length.toString(8).padStart(11, "0")}\0`, 124, "latin1");
  header.write("00000000000\0", 136, "latin1");
  header.fill(0x20, 148, 156);
  header.write(type, 156, 1, "latin1");
  header.write("ustar\0", 257, "latin1");
  header.write("00", 263, "latin1");
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "latin1");
  const pad = Buffer.alloc((512 - (bytes.length % 512)) % 512, 0);
  return Buffer.concat([header, bytes, pad]);
}

function rawArchive(entries: Array<{ path: string; bytes: Buffer; type?: string }>): Buffer {
  return gzipSync(Buffer.concat([...entries.map((entry) => rawEntry(entry.path, entry.bytes, entry.type)), Buffer.alloc(1024, 0)]));
}

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** A package whose inventory honestly lists `entries`, so only the content check can refuse it. */
function honestArchive(manifest: unknown, entries: Array<{ path: string; bytes: Buffer }>): Buffer {
  const all = [{ path: BOT_PACKAGE_MANIFEST_PATH, bytes: Buffer.from(JSON.stringify(manifest)) }, ...entries];
  const inventory = all.map((entry) => ({ path: entry.path, size: entry.bytes.length, sha256: sha(entry.bytes) }));
  const transport = { schemaVersion: 1, kind: "moshi-bot", name: (manifest as { name: string }).name, createdAt: "2026-11-20T08:00:00.000Z", files: inventory, digest: packageDigest(inventory) };
  return rawArchive([{ path: BOT_PACKAGE_TRANSPORT_PATH, bytes: Buffer.from(JSON.stringify(transport)) }, ...all]);
}

describe("Bot package archive", () => {
  it("writes a package and reads back exactly its parts, each hash checked", () => {
    const archive = writeBotPackage({ bot, files, createdAt: bot.exportedAt });
    expect(archive.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));
    const read = readBotPackage(archive);
    expect(read.bot).toEqual(bot);
    expect([...read.files.keys()].sort()).toEqual(files.map((file) => file.path).sort());
    expect(read.files.get("memory/notebook.md")!.toString()).toContain("发布在周四");
    // The same input packs to the same bytes.
    expect(writeBotPackage({ bot, files, createdAt: bot.exportedAt }).equals(archive)).toBe(true);
  });

  it("refuses a path outside the package, a link, a hidden file, and a part bot.json does not declare", () => {
    expect(isPackagePathShape("../etc/passwd")).toBe(false);
    expect(isPackagePathShape("skills/x/../../a")).toBe(false);
    expect(isPackagePathShape("/abs")).toBe(false);
    expect(isPackagePathShape("skills/.hidden/SKILL.md")).toBe(false);
    expect(() => readTarGzip(rawArchive([{ path: "../evil.sh", bytes: Buffer.from("x") }]), 1 << 20)).toThrow("bot-package-path-not-allowed");
    expect(() => readTarGzip(rawArchive([{ path: "SOUL.md", bytes: Buffer.alloc(0), type: "2" }]), 1 << 20)).toThrow("bot-package-entry-not-file");
    expect(() => readTarGzip(rawArchive([{ path: "a", bytes: Buffer.from("1") }, { path: "a", bytes: Buffer.from("2") }]), 1 << 20)).toThrow("bot-package-path-not-allowed");
    // A skill folder named outside the rules, honestly inventoried, is still not a part.
    expect(() => readBotPackage(honestArchive(bot, [...files, { path: "skills/Evil Name/SKILL.md", bytes: Buffer.from("x") }]))).toThrow("bot-package-path-not-allowed");
    // A file bot.json does not declare.
    expect(() => readBotPackage(honestArchive({ ...bot, skills: [] }, files))).toThrow("bot-package-undeclared-part");
    expect(() => writeTarGzip([{ path: "../x", bytes: Buffer.from("") }])).toThrow();
  });

  it("refuses a file changed after it was packed", () => {
    const archive = writeBotPackage({ bot, files, createdAt: bot.exportedAt });
    const entries = readTarGzip(archive, 1 << 20);
    const tampered = entries.map((entry) => entry.path === "SOUL.md" ? { ...entry, bytes: Buffer.from("# 别的东西\n") } : entry);
    expect(() => readBotPackage(rawArchive(tampered))).toThrow("bot-package-identity-mismatch");
    expect(packageErrorText(new Error("bot-package-identity-mismatch"))).toContain("对不上");
  });

  it("refuses something that unpacks past the limit, or isn't a package at all", () => {
    const bomb = gzipSync(Buffer.alloc(20 * 1024 * 1024, 0));
    expect(() => readTarGzip(bomb, 16 * 1024 * 1024)).toThrow("bot-package-invalid");
    expect(() => readBotPackage(Buffer.from("plain text"))).toThrow("bot-package-invalid");
    expect(() => readBotPackage(rawArchive([{ path: "SOUL.md", bytes: Buffer.from("x") }]))).toThrow("bot-package-invalid");
  });

  it("strips unknown keys and lists them, and refuses a newer schema", () => {
    const parsed = parseBotPackage({ ...bot, connectors: [{ token: "x" }], schedules: [{ id: "a", name: "早报", prompt: "看看", kind: "daily", localTime: "09:00", enabled: true }] });
    expect([...parsed.droppedKeys].sort()).toEqual(["connectors", "schedules.0.enabled"]);
    expect("connectors" in parsed.bot).toBe(false);
    expect(() => parseBotPackage({ ...bot, schemaVersion: 2 })).toThrow("bot-package-newer-schema");
    expect(() => parseBotPackage({ ...bot, skills: [{ name: "../escape" }] })).toThrow("bot-package-invalid");
    expect(() => parseBotPackage({ ...bot, skills: [{ name: "a" }, { name: "a" }] })).toThrow("bot-package-duplicate-part");
  });
});
