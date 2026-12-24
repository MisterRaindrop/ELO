import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { CookieImportScope } from "../../../shared/browser-cookies/types";
import { createScopeDomainFilter, groupSourceSites } from "./site-scanner";

describe("scope domain membership", () => {
  const domains = [
    "gitlab.example.com",
    ".gitlab.example.com",
    "example.com",
    ".example.com",
    "payroll.example.com",
    ".sso.example.com",
    "gitlab.example.com.example.org",
  ];

  it("allows a parent domain only with explicit inclusion, never a host-only parent or sibling", () => {
    const scope = { mode: "host", host: "GITLAB.example.com", includeDomainCookies: false } as const;
    expect(domains.filter(createScopeDomainFilter(scope)!)).toEqual(["gitlab.example.com", ".gitlab.example.com"]);
    expect(domains.filter(createScopeDomainFilter({ ...scope, includeDomainCookies: true })!)).toEqual([
      "gitlab.example.com",
      ".gitlab.example.com",
      ".example.com",
    ]);
  });

  it("keeps selected hosts exact even when their parent is selected", () => {
    const hosts = ["EXAMPLE.com", "sso.example.com"];
    const filter = createScopeDomainFilter({ mode: "selected", hosts });
    hosts.push("payroll.example.com");
    expect(domains.filter(filter!)).toEqual(["example.com", ".example.com", ".sso.example.com"]);
  });

  it("normalizes internationalized names consistently for both inputs", () => {
    const filter = createScopeDomainFilter({ mode: "selected", hosts: ["bücher.example"] });
    expect(filter?.(".xn--bcher-kva.example")).toBe(true);
  });

  it("keeps private suffixes out of parent-domain grants", () => {
    const filter = createScopeDomainFilter({ mode: "host", host: "a.github.io", includeDomainCookies: true });
    expect(filter?.(".github.io")).toBe(false);
    expect(filter?.(".b.github.io")).toBe(false);
  });

  it("rejects invalid, local, IP and suffix entries even for all sites", () => {
    const filter = createScopeDomainFilter({ mode: "all", confirmationId: "fixture" });
    const invalid = [
      "localhost",
      ".a.localhost",
      "127.1",
      "0x7f.0.0.1",
      "10.1.1.1",
      "[::1]",
      "internal",
      "co.uk",
      ".github.io",
      "invalid..test",
      "..example.com",
      "bad_host.test",
      "a%2eb.test",
      "x.test/path",
      "x.test:443",
      "a".repeat(64) + ".test",
    ];
    expect([...invalid, ".example.com"].filter(filter!)).toEqual([".example.com"]);
    expect(groupSourceSites(invalid.map((host) => ({ host, cookies: 1 })))).toEqual([]);
  });

  it("fails closed for malformed scopes instead of dropping invalid fields", () => {
    for (const value of [
      undefined,
      null,
      {},
      { mode: "other" },
      { mode: "host", host: "example.com" },
      { mode: "host", host: "127.1", includeDomainCookies: false },
      { mode: "selected", hosts: [Object.create(null)] },
      { mode: "selected", hosts: Array(201).fill("a.example.com") },
      { mode: "selected", hosts: [] },
      { mode: "selected", hosts: ["example.com", "a.localhost"] },
      { mode: "selected", hosts: ["example.com", "127.1"] },
      { mode: "all" },
      { mode: "all", confirmationId: " " },
    ]) {
      expect(createScopeDomainFilter(value as CookieImportScope)).toBeNull();
    }
  });
});

describe("picker metadata", () => {
  it("groups aggregate counts without exposing extra fields or conflating private tenants", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE totals (host TEXT, cookies INTEGER, internal TEXT)");
      const insert = db.prepare("INSERT INTO totals VALUES (?, ?, 'not for IPC')");
      insert.run("sso.example.co.uk", 4);
      insert.run(".Gitlab.example.co.uk", 2);
      insert.run("gitlab.example.co.uk", 1);
      insert.run(".a.github.io", 3);
      insert.run("b.github.io", 2);
      insert.run("localhost", 42);
      const counts = db.prepare("SELECT * FROM totals").all() as { host: string; cookies: number; internal: string }[];
      expect(groupSourceSites(counts)).toEqual([
        {
          site: "a.github.io",
          cookies: 3,
          hosts: [{ site: "a.github.io", host: "a.github.io", cookies: 3, hasDomainCookies: true }],
        },
        {
          site: "b.github.io",
          cookies: 2,
          hosts: [{ site: "b.github.io", host: "b.github.io", cookies: 2, hasDomainCookies: false }],
        },
        {
          site: "example.co.uk",
          cookies: 7,
          hosts: [
            { site: "example.co.uk", host: "gitlab.example.co.uk", cookies: 3, hasDomainCookies: true },
            { site: "example.co.uk", host: "sso.example.co.uk", cookies: 4, hasDomainCookies: false },
          ],
        },
      ]);
    } finally {
      db.close();
    }
  });

  it("ignores zero, negative and invalid counts", () => {
    const counts = [0, -1, 1.5, Number.NaN, Infinity, 2 ** 53];
    expect(groupSourceSites(counts.map((cookies) => ({ host: "example.com", cookies })))).toEqual([]);
  });
});
