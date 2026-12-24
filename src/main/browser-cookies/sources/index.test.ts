import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decryptChromiumCookieValue } from "./decryption";
import { decompressMozLz4 } from "./firefox";
import { createExternalCookieSources } from "./index";
import { deriveMacChromiumV10Key } from "./keychain";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "moshi-sources-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function encryptChromiumV10(rawPassword: string, hostKey: string, value: string, schemaVersion = 24): Buffer {
  const key = pbkdf2Sync(rawPassword, "saltysalt", 1003, 16, "sha1");
  const iv = Buffer.alloc(16, " ");
  const payload =
    schemaVersion >= 24
      ? Buffer.concat([createHash("sha256").update(hostKey).digest(), Buffer.from(value, "utf8")])
      : Buffer.from(value, "utf8");
  const cipher = createCipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([Buffer.from("v10", "ascii"), cipher.update(payload), cipher.final()]);
}

function encodeMozLz4LiteralOnly(payload: Buffer): Buffer {
  // Simple valid LZ4 literal-only block for testing bounded decompression.
  const chunks: Buffer[] = [Buffer.from("mozLz40\0", "ascii")];
  const sizeBuf = Buffer.alloc(4);
  sizeBuf.writeUInt32LE(payload.length, 0);
  chunks.push(sizeBuf);

  const len = payload.length;
  if (len < 15) {
    chunks.push(Buffer.from([len << 4]), payload);
  } else {
    const extra: number[] = [0xf0];
    let rem = len - 15;
    while (rem >= 255) {
      extra.push(255);
      rem -= 255;
    }
    extra.push(rem);
    chunks.push(Buffer.from(extra), payload);
  }
  return Buffer.concat(chunks);
}

describe("macOS external cookie sources (synthetic SQLite + mock Keychain)", () => {
  it("detects Chrome multi-profile, lists sites without Keychain, decrypts schema v24, skips Google integrity & v20, and finds freshest site", async () => {
    const homeDir = makeTempHome();
    const chromeRoot = join(homeDir, "Library", "Application Support", "Google", "Chrome");
    const profileDir = join(chromeRoot, "Profile 1");
    mkdirSync(join(profileDir, "Network"), { recursive: true });

    writeFileSync(
      join(chromeRoot, "Local State"),
      JSON.stringify({
        profile: {
          last_used: "Profile 1",
          info_cache: {
            "Profile 1": { name: "Work", user_name: "dev@example.com" },
          },
        },
      }),
    );

    const dbPath = join(profileDir, "Network", "Cookies");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE meta (key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR);
      INSERT INTO meta (key, value) VALUES ('version', '24');
      CREATE TABLE cookies (
        creation_utc INTEGER NOT NULL,
        host_key TEXT NOT NULL,
        name TEXT NOT NULL,
        value TEXT NOT NULL,
        path TEXT NOT NULL,
        expires_utc INTEGER NOT NULL,
        is_secure INTEGER NOT NULL,
        is_httponly INTEGER NOT NULL,
        samesite INTEGER NOT NULL,
        last_update_utc INTEGER NOT NULL,
        encrypted_value BLOB NOT NULL,
        top_frame_site_key TEXT NOT NULL DEFAULT '',
        has_cross_site_ancestor INTEGER NOT NULL DEFAULT 0
      );
    `);

    const futureMicros = BigInt(Math.floor(Date.now() / 1000) + 3600) * 1_000_000n + 11_644_473_600_000_000n;
    const nowMicros = BigInt(Math.floor(Date.now() / 1000)) * 1_000_000n + 11_644_473_600_000_000n;
    const insert = db.prepare(`
      INSERT INTO cookies (creation_utc, host_key, name, value, path, expires_utc, is_secure, is_httponly, samesite, last_update_utc, encrypted_value)
      VALUES (?, ?, ?, '', '/', ?, 1, 1, 1, ?, ?)
    `);

    insert.run(nowMicros, "gitlab.example.com", "_gitlab_session", futureMicros, nowMicros, encryptChromiumV10("mock-secret", "gitlab.example.com", "sess-abc"));
    insert.run(nowMicros, ".example.com", "sso_token", futureMicros, nowMicros, encryptChromiumV10("mock-secret", ".example.com", "sso-xyz"));
    insert.run(nowMicros, "payroll.example.com", "payroll_sid", futureMicros, nowMicros, encryptChromiumV10("mock-secret", "payroll.example.com", "pay-999"));
    insert.run(nowMicros, ".google.com", "SIDCC", futureMicros, nowMicros, encryptChromiumV10("mock-secret", ".google.com", "bound"));
    insert.run(nowMicros, "gitlab.example.com", "v20_cookie", futureMicros, nowMicros, Buffer.concat([Buffer.from("v20"), Buffer.alloc(32, 7)]));
    db.close();

    const keychainRunner = vi.fn(async () => "mock-secret");
    const sources = createExternalCookieSources({
      env: { platform: "darwin", homeDir },
      keychainRunner,
    });

    const detected = await sources.detectInstalledBrowsers();
    expect(detected).toHaveLength(1);
    expect(detected[0].family).toBe("chrome");
    expect(detected[0].selectedProfile).toBe("Profile 1");
    expect(detected[0].profiles[0].account).toBe("dev@example.com");

    // Site listing must NOT invoke Keychain
    const listed = await sources.listSourceSites("chrome", "Profile 1");
    expect(listed.ok).toBe(true);
    expect(keychainRunner).not.toHaveBeenCalled();

    // Silent freshness scan must NOT invoke Keychain
    const freshest = await sources.findFreshestSiteSource("gitlab.example.com", "example.com");
    expect(freshest?.browserFamily).toBe("chrome");
    expect(freshest?.profileDirectory).toBe("Profile 1");
    expect(keychainRunner).not.toHaveBeenCalled();

    // Host-scoped import includes gitlab.example.com + .example.com, excludes payroll.example.com, protects v20
    const read = await sources.readSourceCookies({
      family: "chrome",
      profileDirectory: "Profile 1",
      scope: { mode: "host", host: "gitlab.example.com", includeDomainCookies: true },
    });
    expect(keychainRunner).toHaveBeenCalledTimes(1);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.cookies.map((c) => `${c.domain}:${c.name}=${c.value}`)).toEqual([
        "gitlab.example.com:_gitlab_session=sess-abc",
        ".example.com:sso_token=sso-xyz",
      ]);
      expect(read.protectedSlots).toHaveLength(1);
      expect(read.protectedSlots[0].name).toBe("v20_cookie");
      expect(read.warning?.reason).toBe("app-bound-encryption");
    }
  });

  it("rejects schema v24 cookies decrypted with wrong host hash or wrong key", () => {
    const encrypted = encryptChromiumV10("secret-1", "gitlab.example.com", "value-1", 24);
    const wrongKey = deriveMacChromiumV10Key("wrong-secret");
    expect(decryptChromiumCookieValue(encrypted, wrongKey, "gitlab.example.com", 24)).toBeNull();
    const rightKey = deriveMacChromiumV10Key("secret-1");
    expect(decryptChromiumCookieValue(encrypted, rightKey, "other.example.com", 24)).toBeNull();
    expect(decryptChromiumCookieValue(encrypted, rightKey, "gitlab.example.com", 24)).toBe("value-1");
  });

  it("reads Firefox moz_cookies (FF 142+ ms expiry) and bounded recovery.jsonlz4 session cookies", async () => {
    const homeDir = makeTempHome();
    const ffRoot = join(homeDir, "Library", "Application Support", "Firefox");
    const profFolder = join(ffRoot, "Profiles", "abc.default-release");
    mkdirSync(join(profFolder, "sessionstore-backups"), { recursive: true });
    writeFileSync(
      join(ffRoot, "profiles.ini"),
      "[Profile0]\nName=default-release\nIsRelative=1\nPath=Profiles/abc.default-release\nDefault=1\n",
    );

    const db = new DatabaseSync(join(profFolder, "cookies.sqlite"));
    db.exec(`
      PRAGMA user_version = 16;
      CREATE TABLE moz_cookies (
        name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER,
        isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER,
        creationTime INTEGER, updateTime INTEGER, originAttributes TEXT
      );
    `);
    const futureMs = (Math.floor(Date.now() / 1000) + 3600) * 1000;
    const nowMicros = Date.now() * 1000;
    db.prepare(
      "INSERT INTO moz_cookies VALUES (?, ?, ?, '/', ?, 1, 1, 1, ?, ?, '')",
    ).run("persisted", "p-val", "gitlab.example.com", futureMs, nowMicros, nowMicros);
    db.prepare(
      "INSERT INTO moz_cookies VALUES (?, ?, ?, '/', ?, 1, 1, 1, ?, ?, '^userContextId=1')",
    ).run("container_secret", "c-val", "gitlab.example.com", futureMs, nowMicros, nowMicros);
    db.close();

    const recoveryJson = Buffer.from(
      JSON.stringify({
        cookies: [
          {
            host: "gitlab.example.com",
            name: "session_only",
            value: "s-val",
            path: "/",
            secure: true,
            httponly: true,
            sameSite: 1,
          },
        ],
      }),
      "utf8",
    );
    writeFileSync(join(profFolder, "sessionstore-backups", "recovery.jsonlz4"), encodeMozLz4LiteralOnly(recoveryJson));

    const sources = createExternalCookieSources({ env: { platform: "darwin", homeDir } });
    const res = await sources.readSourceCookies({
      family: "firefox",
      scope: { mode: "host", host: "gitlab.example.com", includeDomainCookies: true },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.cookies.map((c) => `${c.name}=${c.value}`)).toEqual([
        "session_only=s-val",
        "persisted=p-val",
      ]);
    }
  });

  it("rejects mozLz4 headers declaring > 256MB output", () => {
    const bad = Buffer.alloc(16);
    Buffer.from("mozLz40\0", "ascii").copy(bad, 0);
    bad.writeUInt32LE(300 * 1024 * 1024, 8);
    expect(() => decompressMozLz4(bad)).toThrow(/256MB/u);
  });

  it("validates scope and profile and gracefully reports unsupported platform on non-macOS", async () => {
    const sources = createExternalCookieSources({ env: { platform: "win32" } });
    expect(await sources.listSourceSites("arc", "../sibling")).toMatchObject({
      ok: false,
      reasonCode: "invalidBrowserProfile",
    });
    expect(
      await sources.readSourceCookies({
        family: "edge",
        scope: { mode: "selected", hosts: [] },
      }),
    ).toMatchObject({ ok: false, reasonCode: "invalidScope" });
    expect(await sources.listSourceSites("chrome")).toMatchObject({
      ok: false,
      reasonCode: "unsupportedPlatformSource",
    });
  });
});
