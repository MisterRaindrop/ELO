import { readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Cookie, Session } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CookieRefreshServiceApi, PartitionImportRecord } from "../contracts";
import { createCookieRefreshService } from "./index";
import { fingerprint } from "./refresh-model";
import { RefreshStore } from "./refresh-store";

const partition = "persist:profile-a";
const host = "login.example.org";
const source = { browserFamily: "chrome", browserLabel: "Chrome", profileDirectory: "p1", profileName: "test" } as const;
const cookie: Cookie = {
  name: "example", domain: host, value: "synthetic-sensitive-value", path: "/", httpOnly: true, sameSite: "lax",
};
let directory: string;
let file: string;
let service: CookieRefreshServiceApi;
let epoch: number;
const get = vi.fn<() => Promise<Cookie[]>>();
const targetSession = { cookies: { get } } as unknown as Session;
const common = { partition, targetSession, expectedEpoch: 0, currentEpoch: () => epoch };
const record = (patch: Partial<Parameters<CookieRefreshServiceApi["recordImport"]>[0]> = {}) =>
  service.recordImport({
    ...common, source, scope: { mode: "host", host, includeDomainCookies: true },
    importedDomains: [host], ...patch,
  });

function refresh(includeChanged = false) {
  return service.refresh({
    ...common, includeChanged,
    readSource: vi.fn(() => { throw new Error("unexpected external access"); }),
    writeCookies: vi.fn(() => { throw new Error("unexpected cookie write"); }),
    saveAfterImport: vi.fn(() => { throw new Error("unexpected snapshot write"); }),
  });
}

async function persisted(): Promise<PartitionImportRecord> {
  return JSON.parse(await readFile(file, "utf8")).partitions[partition];
}

beforeEach(async () => {
  epoch = 0;
  get.mockReset().mockResolvedValue([cookie]);
  directory = await mkdtemp(join(tmpdir(), "moshi-fingerprints-"));
  file = join(directory, "browser-cookies", "import-records.json");
  service = createCookieRefreshService({ dataDirectory: directory });
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("partition import records", () => {
  it("stores only fingerprints for matching hosts and reads a fresh protection set after a restart", async () => {
    const parent = { ...cookie, name: "domain", domain: ".example.org" };
    get.mockResolvedValue([cookie, parent, { ...cookie, domain: "pay.example.org" }, { ...cookie, domain: "other.net" }]);
    await record();
    const raw = await readFile(file, "utf8");
    expect(raw).not.toContain(cookie.value);
    expect(raw).not.toContain("pay.example.org");
    expect(raw).not.toContain("other.net");
    expect(await readdir(dirname(file))).toEqual(["import-records.json"]);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await persisted()).sites["example.org"]).toEqual({
      hosts: [host], importedAt: expect.any(Number), cookies: [fingerprint(cookie), fingerprint(parent)],
    });
    const restarted = createCookieRefreshService({ dataDirectory: directory });
    expect(await restarted.getRefreshSource(partition)).toMatchObject({
      ...source, siteCount: 1, allSites: false, lastRefreshedAt: null,
    });
    (await restarted.getProtectedSites(partition)).clear();
    expect(await restarted.getProtectedSites(partition)).toEqual(new Set(["example.org"]));
    expect(await restarted.getProtectedSites("another")).toEqual(new Set());
  });

  it("merges same-site hosts while retaining the previous host's baseline and omitting unauthorized domains", async () => {
    get.mockResolvedValue([cookie, { ...cookie, domain: ".example.org" }]);
    await record({ scope: { mode: "host", host, includeDomainCookies: false } });
    const sibling = { ...cookie, domain: "sso.example.org" };
    get.mockResolvedValue([{ ...cookie, value: "local-edit" }, sibling]);
    await record({
      scope: { mode: "selected", hosts: [sibling.domain] },
      importedDomains: [sibling.domain, "tracking.example.net"], source: { ...source, profileName: "renamed" },
    });
    expect((await persisted()).sites).toEqual({
      "example.org": {
        hosts: [host, sibling.domain], hostOnlyHosts: [host], importedAt: expect.any(Number),
        cookies: [fingerprint(cookie), fingerprint(sibling)],
      },
    });
  });

  it("keeps private suffix tenants distinct, filters local hosts and serializes two concurrent partitions", async () => {
    const domains = ["x.one.github.io", "two.github.io", "localhost", "127.0.0.1"];
    get.mockResolvedValue(domains.map((domain) => ({ ...cookie, domain })));
    await Promise.all([
      record({ scope: { mode: "all", confirmationId: "test-only" }, importedDomains: domains }),
      record({ partition: "other" }),
    ]);
    expect(await service.getProtectedSites(partition)).toEqual(new Set(["one.github.io", "two.github.io"]));
    expect((await persisted()).sites["two.github.io"].hosts).toBe("all");
    expect((await service.getRefreshSource(partition))?.allSites).toBe(true);
    await service.clearRecord("other");
    const restarted = createCookieRefreshService({ dataDirectory: directory });
    expect(await restarted.getRefreshSource("other")).toBeNull();
    expect((await restarted.getProtectedSites(partition)).size).toBe(2);
  });

  it.each([{ browserFamily: "edge" as const }, { profileDirectory: "p2" }])(
    "replaces the complete record when switching source %o", async (change) => {
      await record({ scope: { mode: "all", confirmationId: "test" } });
      const nextHost = "app.example.net";
      get.mockResolvedValue([{ ...cookie, domain: nextHost }]);
      await record({
        source: { ...source, ...change }, scope: { mode: "selected", hosts: [nextHost] }, importedDomains: [nextHost],
      });
      expect(await service.getProtectedSites(partition)).toEqual(new Set(["example.net"]));
      expect(await service.getRefreshSource(partition)).toMatchObject({ ...change, siteCount: 1, allSites: false });
      expect(await readFile(file, "utf8")).not.toContain("example.org");
    },
  );

  it("propagates a corrupt registry error to the gateway, retaining the original file", async () => {
    await mkdir(dirname(file));
    await writeFile(file, "invalid-json");
    await expect(service.getProtectedSites(partition)).rejects.toThrow();
    await expect(record()).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("invalid-json");
  });
});

describe("epoch, clear and local preflight", () => {
  it("skips stale calls and aborts an import if the epoch moves during the local read", async () => {
    epoch = 1;
    await record();
    expect(get).not.toHaveBeenCalled();
    epoch = 0;
    get.mockImplementationOnce(async () => { epoch++; return [cookie]; });
    await record();
    expect(await service.getRefreshSource(partition)).toBeNull();
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rechecks the epoch after writing a temporary file, before committing", async () => {
    await record();
    const before = await readFile(file, "utf8");
    const store = new RefreshStore(directory);
    const current = store.guard(partition, 0, () => {
      if (readdirSync(dirname(file)).some((f) => f.endsWith(".tmp"))) epoch++;
      return epoch;
    });
    await store.update(partition, current, (old) => ({ ...old!, lastRefreshedAt: 42 }));
    expect(epoch).toBe(1);
    expect(await readFile(file, "utf8")).toBe(before);
    expect(await readdir(dirname(file))).toEqual(["import-records.json"]);
  });

  it("invalidates an in-flight observation on clear even when the caller's epoch stays constant", async () => {
    await record();
    get.mockImplementationOnce(async () => { await service.clearRecord(partition); return [cookie]; });
    await record();
    expect(await service.getRefreshSource(partition)).toBeNull();
    expect(await service.getProtectedSites(partition)).toEqual(new Set());
  });

  it("aborts stale refresh without advancing any timestamps or restoring cleared metadata", async () => {
    expect(await refresh()).toMatchObject({ ok: false, reasonCode: "noRefreshSource" });
    await record();
    get.mockImplementationOnce(async () => {
      epoch++;
      await service.clearRecord(partition);
      return [cookie];
    });
    expect(await refresh()).toMatchObject({ ok: false, reasonCode: "notAuthorized" });
    expect(await service.getRefreshSource(partition)).toBeNull();
  });

  it("preserves a local re-login without touching source, and overwrites when includeChanged is true", async () => {
    await record();
    const before = await readFile(file, "utf8");
    get.mockResolvedValue([{ ...cookie, value: "locally-changed" }]);
    expect(await refresh()).toMatchObject({
      ok: true, summary: { refresh: { keptChangedSites: ["example.org"], refreshedSites: [] } },
    });
    expect(await readFile(file, "utf8")).toBe(before);

    const refreshedCookie: Cookie = { ...cookie, value: "fresh-from-chrome" };
    const saveAfterImport = vi.fn(async () => undefined);
    const result = await service.refresh({
      ...common,
      includeChanged: true,
      readSource: vi.fn(async () => ({
        ok: true as const,
        browser: {
          family: "chrome" as const,
          label: "Chrome",
          profiles: [{ name: "test", directory: "p1" }],
          selectedProfile: "p1",
          cookiesPath: "/tmp/Cookies",
        },
        totalRows: 1,
        cookies: [
          {
            url: `https://${host}/`,
            name: refreshedCookie.name,
            value: refreshedCookie.value,
            domain: refreshedCookie.domain!,
            path: refreshedCookie.path!,
            secure: true,
            httpOnly: true,
            sameSite: "lax" as const,
            partition: { status: "unpartitioned" as const },
          },
        ],
        protectedSlots: [],
        skipped: 0,
        googleCookiesSkipped: 0,
        partitionSkipped: 0,
      })),
      writeCookies: vi.fn(async () => {
        get.mockResolvedValue([refreshedCookie]);
        return {
          confirmedCount: 1,
          rejectedCount: 0,
          unknownCount: 0,
          expiredCount: 0,
          partitionSkippedCount: 0,
          slotCollisions: 0,
          domains: [host],
          confirmedKeys: ["k1"],
        };
      }),
      saveAfterImport,
    });
    expect(result).toMatchObject({
      ok: true,
      summary: { importedCookies: 1, refresh: { refreshedSites: ["example.org"], keptChangedSites: [] } },
    });
    expect(saveAfterImport).toHaveBeenCalledOnce();
  });

  it("preserves host-only scope across refreshes and never imports excluded parent-domain cookies", async () => {
    const parentCookie: Cookie = { ...cookie, name: "sso", domain: ".example.org", value: "parent-value" };
    get.mockResolvedValue([cookie, parentCookie]);
    await record({ scope: { mode: "host", host, includeDomainCookies: false } });
    expect((await persisted()).sites["example.org"]).toMatchObject({
      hosts: [host],
      hostOnlyHosts: [host],
      cookies: [fingerprint(cookie)],
    });

    const readSource = vi.fn(async () => ({
      ok: true as const,
      browser: {
        family: "chrome" as const,
        label: "Chrome",
        profiles: [{ name: "test", directory: "p1" }],
        selectedProfile: "p1",
        cookiesPath: "/tmp/Cookies",
      },
      totalRows: 2,
      cookies: [
        {
          url: `https://${host}/`,
          name: cookie.name,
          value: "rotated-host-only",
          domain: host,
          path: "/",
          secure: true,
          httpOnly: true,
          sameSite: "lax" as const,
          partition: { status: "unpartitioned" as const },
        },
        {
          url: "https://example.org/",
          name: parentCookie.name,
          value: "parent-from-source",
          domain: ".example.org",
          path: "/",
          secure: true,
          httpOnly: true,
          sameSite: "lax" as const,
          partition: { status: "unpartitioned" as const },
        },
      ],
      protectedSlots: [],
      skipped: 0,
      googleCookiesSkipped: 0,
      partitionSkipped: 0,
    }));
    const writeCookies = vi.fn(async (_session, rows) => {
      get.mockResolvedValue([{ ...cookie, value: "rotated-host-only" }, parentCookie]);
      return {
        confirmedCount: rows.length,
        rejectedCount: 0,
        unknownCount: 0,
        expiredCount: 0,
        partitionSkippedCount: 0,
        slotCollisions: 0,
        domains: rows.map((r: { domain: string }) => r.domain),
        confirmedKeys: rows.map((_: unknown, idx: number) => `k${idx}`),
      };
    });

    const result = await service.refresh({
      ...common,
      includeChanged: false,
      readSource,
      writeCookies,
      saveAfterImport: vi.fn(async () => undefined),
    });
    expect(readSource).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { mode: "host", host, includeDomainCookies: false },
      }),
    );
    expect(writeCookies).toHaveBeenCalledOnce();
    expect(writeCookies.mock.calls[0][1].map((c: { domain: string }) => c.domain)).toEqual([host]);
    expect(result).toMatchObject({
      ok: true,
      summary: { importedCookies: 1, refresh: { refreshedSites: ["example.org"] } },
    });
    expect((await persisted()).sites["example.org"].cookies.map((c) => c.d)).toEqual([host]);
  });

  it("rechecks local changes after awaiting readSource so concurrent tab updates are not overwritten", async () => {
    await record();
    const writeCookies = vi.fn(async () => {
      throw new Error("must not overwrite local change made during readSource");
    });
    const saveAfterImport = vi.fn(async () => undefined);
    const readSource = vi.fn(async () => {
      // Simulate the active tab rotating its session cookie while Keychain / DB read was in flight.
      get.mockResolvedValue([{ ...cookie, value: "rotated-in-tab-during-read" }]);
      return {
        ok: true as const,
        browser: {
          family: "chrome" as const,
          label: "Chrome",
          profiles: [{ name: "test", directory: "p1" }],
          selectedProfile: "p1",
          cookiesPath: "/tmp/Cookies",
        },
        totalRows: 1,
        cookies: [
          {
            url: `https://${host}/`,
            name: cookie.name,
            value: "older-from-chrome",
            domain: host,
            path: "/",
            secure: true,
            httpOnly: true,
            sameSite: "lax" as const,
            partition: { status: "unpartitioned" as const },
          },
        ],
        protectedSlots: [],
        skipped: 0,
        googleCookiesSkipped: 0,
        partitionSkipped: 0,
      };
    });

    const result = await service.refresh({
      ...common,
      includeChanged: false,
      readSource,
      writeCookies,
      saveAfterImport,
    });
    expect(writeCookies).not.toHaveBeenCalled();
    expect(saveAfterImport).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: true,
      summary: {
        importedCookies: 0,
        refresh: { keptChangedSites: ["example.org"], refreshedSites: [] },
      },
    });
  });
});

describe("committing fingerprint observations", () => {
  const original = fingerprint(cookie);
  const changed = fingerprint({ ...cookie, value: "updated" });
  const observation = {
    site: "example.org", includeChanged: false, local: [original], source: [changed], confirmed: [changed],
  };

  it("commits a confirmed change, preserves importedAt on renewal and never advances time for a logout", async () => {
    await record();
    const store = new RefreshStore(directory);
    const current = store.guard(partition, 0, () => epoch);
    const now = Date.now() + 100;
    const initial = (await store.read(partition))!;
    const updated = await store.applyObservations(partition, current, initial, [observation], now);
    expect(updated?.refreshedSites).toEqual(["example.org"]);
    const after = (await store.read(partition))!;
    expect(after.sites["example.org"].importedAt).toBe(now);
    const renewed = { ...changed, e: now / 1000 + 300 };
    const renewal = { ...observation, local: [changed], source: [renewed], confirmed: [renewed] };
    const result = await store.applyObservations(partition, current, after, [renewal], now + 10);
    expect(result?.renewedSites).toEqual(["example.org"]);
    const latest = (await store.read(partition))!;
    expect(latest.sites["example.org"].importedAt).toBe(now);
    const empty = { ...observation, local: [renewed], source: [], confirmed: [] };
    const logout = await store.applyObservations(partition, current, latest, [empty], now + 20);
    expect(logout?.sourceEmptySites).toEqual(["example.org"]);
    expect((await persisted()).lastRefreshedAt).toBe(now + 10);
    expect((await persisted()).sites["example.org"].cookies).toEqual([renewed]);
  });

  it("preserves the unconfirmed baseline after a partial result", async () => {
    const second = { ...cookie, name: "second" };
    get.mockResolvedValue([cookie, second]);
    await record();
    const store = new RefreshStore(directory);
    const partial = {
      ...observation, local: [original, fingerprint(second)],
      source: [changed, { ...changed, n: "second" }], failure: { reason: "partial" },
    };
    const result = await store.applyObservations(partition, () => true, (await store.read(partition))!, [partial], Date.now());
    expect(result?.failedSites).toEqual(["example.org"]);
    const after = await persisted();
    expect(after.lastRefreshedAt).toBeNull();
    expect(after.sites["example.org"].cookies).toEqual([fingerprint(second), changed]);
  });

  it("rejects late observations after a source change or epoch bump", async () => {
    await record();
    const store = new RefreshStore(directory);
    const current = store.guard(partition, 0, () => epoch);
    const old = (await store.read(partition))!;
    await store.update(partition, current, () => ({ ...old, source: { ...source, profileDirectory: "p2" } }));
    expect(await store.applyObservations(partition, current, old, [observation], 100)).toBeNull();
    const latest = (await store.read(partition))!;
    epoch++;
    expect(await store.applyObservations(partition, current, latest, [observation], 200)).toBeNull();
    expect((await persisted()).sites["example.org"].cookies).toEqual([original]);
  });
});
