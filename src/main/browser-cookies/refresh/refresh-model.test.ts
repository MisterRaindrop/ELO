import { createHash } from "node:crypto";
import type { Cookie } from "electron";
import { describe, expect, it } from "vitest";
import type { SiteImportRecord } from "../contracts";
import { evaluateSite, fingerprint, siteChangedSinceImport, summarizeSites } from "./refresh-model";

const cookie: Cookie = {
  name: "example", value: "synthetic-value", domain: ".example.org", path: "/",
  httpOnly: true, expirationDate: 200, sameSite: "lax",
};
const previous = fingerprint(cookie);
const changed = fingerprint({ ...cookie, value: "new-local-example" });
const extended = { ...previous, e: 400 };
const expired = { ...previous, e: 100 };
const added = { ...previous, n: "additional" };
const baseline: SiteImportRecord = { importedAt: 500, hosts: ["www.example.org"], cookies: [previous] };

function observe(patch: Partial<Parameters<typeof evaluateSite>[0]>) {
  return evaluateSite({
    site: "example.org", baseline, local: [previous], source: [previous], confirmed: [],
    includeChanged: false, nowMs: 100_000, ...patch,
  });
}

describe("fingerprints", () => {
  it("hashes the value only and persists just the compact contract fields", () => {
    expect(previous).toEqual({
      n: "example", d: ".example.org", p: "/", ho: 1, e: 200,
      h: createHash("sha256").update(cookie.value).digest("base64url").slice(0, 16),
    });
    expect(Object.keys(fingerprint({ ...cookie, expirationDate: undefined, httpOnly: false }))).toEqual([
      "n", "d", "p", "h",
    ]);
    expect(JSON.stringify(previous)).not.toContain(cookie.value);
  });

  it("does not classify natural expiry (including equality), expiry edits or new preferences as local login changes", () => {
    expect(siteChangedSinceImport([expired], [], 100)).toBe(false);
    expect(siteChangedSinceImport([expired], [changed], 101)).toBe(false);
    expect(siteChangedSinceImport([previous], [extended, { ...added, ho: undefined }], 100)).toBe(false);
    expect(siteChangedSinceImport([previous], [], 199.9)).toBe(true);
    expect(siteChangedSinceImport([{ ...previous, e: undefined }], [], 100_000)).toBe(true);
  });

  it("counts equal-coordinate twins separately", () => {
    expect(siteChangedSinceImport([previous, changed], [changed, previous], 100)).toBe(false);
    expect(siteChangedSinceImport([previous, previous], [previous], 100)).toBe(true);
  });
});

describe("site refresh decisions from observations and receipts", () => {
  it("updates the baseline and import time only for confirmed values", () => {
    const result = observe({ source: [changed], confirmed: [changed] });
    expect(result.outcome).toMatchObject({ state: "updated", importedCookies: 1 });
    expect(result.next).toEqual({ ...baseline, importedAt: 100_000, cookies: [changed] });
  });

  it("renews expiry without changing importedAt, even after natural expiry", () => {
    const result = observe({ source: [extended], confirmed: [extended] });
    expect(result.outcome.state).toBe("renewed");
    expect(result.next).toEqual({ ...baseline, cookies: [extended] });
    const natural = observe({
      baseline: { ...baseline, cookies: [expired] }, local: [], source: [extended], confirmed: [extended],
    });
    expect(natural.outcome.state).toBe("renewed");
    expect(natural.next.importedAt).toBe(baseline.importedAt);
  });

  it("leaves an identical baseline alone without requiring a receipt", () => {
    const result = observe({});
    expect(result.outcome.state).toBe("upToDate");
    expect(result.next).toBe(baseline);
  });

  it("keeps changed values, early deletions and newly created HttpOnly cookies", () => {
    for (const local of [[changed], [], [previous, added]]) {
      const result = observe({ local });
      expect(result.outcome.state).toBe("keptLocal");
      expect(result.next).toBe(baseline);
    }
    const allowed = observe({ local: [changed], includeChanged: true, confirmed: [previous] });
    expect(allowed.outcome.state).toBe("updated");
  });

  it("leaves local state intact when the source is signed out or all entries have expired", () => {
    for (const source of [[], [expired], [{ ...expired, e: 0 }]]) {
      const result = observe({ source });
      expect(result.outcome.state).toBe("sourceEmpty");
      expect(result.next).toBe(baseline);
    }
  });

  it("distinguishes read failure from source logout and accepts only matching write receipts", () => {
    const unread = observe({ source: [], failure: { reason: "unread" } });
    expect(unread.outcome).toMatchObject({ state: "failed", reason: "unread" });
    expect(unread.next).toBe(baseline);
    const rejected = observe({ source: [changed], confirmed: [previous] });
    expect(rejected.outcome).toMatchObject({ state: "failed", failedCookies: 1 });
    expect(rejected.next).toBe(baseline);
    const partial = observe({
      baseline: { ...baseline, cookies: [previous, added] }, local: [previous, added],
      source: [changed, { ...added, h: changed.h }], confirmed: [changed], failure: { reason: "partial", count: 1 },
    });
    expect(partial.outcome).toMatchObject({ state: "failed", failedCookies: 1, importedCookies: 1 });
    expect(partial.next.cookies).toEqual([added, changed]);
  });

  it("provides disjoint lists for the six states", () => {
    const states = ["updated", "renewed", "upToDate", "keptLocal", "sourceEmpty", "failed"] as const;
    const outcomes = states.map((state, i) => ({ site: `s${i}.org`, state }));
    expect(summarizeSites(outcomes)).toEqual({
      refreshedSites: ["s0.org"], renewedSites: ["s1.org"], upToDateSites: ["s2.org"],
      keptChangedSites: ["s3.org"], sourceEmptySites: ["s4.org"], failedSites: ["s5.org"], outcomes,
    });
  });
});
