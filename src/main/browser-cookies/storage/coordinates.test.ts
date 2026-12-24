import { describe, expect, it } from "vitest";
import { cookieCoordinateKey } from "./coordinates";
import { isGoogleSourceBoundCookie } from "./exclusions";

const base = { name: "theme", domain: "GitLab.Example.COM", path: "/" };
const key = { topLevelSite: "https://example.org", hasCrossSiteAncestor: false };

describe("cookie coordinates", () => {
  it("normalizes domains but keeps scope, case-sensitive names and exact paths distinct", () => {
    const slots = [
      base,
      { ...base, domain: ".gitlab.example.com" },
      { ...base, path: "/a" },
      { ...base, name: "Theme" },
      { ...base, partitionKey: key },
      { ...base, partitionKey: { ...key, hasCrossSiteAncestor: true } },
      { ...base, partitionKey: { ...key, topLevelSite: "http://example.org" } },
    ];
    const keys = slots.map(cookieCoordinateKey);
    expect(keys).not.toContain(null);
    expect(new Set(keys).size).toBe(slots.length);
    expect(cookieCoordinateKey({ ...base, domain: "gitlab.example.com." })).toBe(keys[0]);
    expect(cookieCoordinateKey({ ...base, hostOnly: false })).toBe(keys[1]);
    expect(cookieCoordinateKey({ ...base, partition: { status: "unpartitioned" } })).toBe(keys[0]);
    expect(
      cookieCoordinateKey({
        ...base,
        partition: { status: "partitioned", partitionKey: { ...key, topLevelSite: "https://EXAMPLE.org/" } },
      }),
    ).toBe(keys[4]);
  });

  it("does not collapse unreadable, opaque, nonce or invalid partitions into the default slot", () => {
    expect(cookieCoordinateKey({ ...base, partition: { status: "unreadable", reason: "opaque" } })).toBeNull();
    expect(cookieCoordinateKey({ ...base, partitionKeyOpaque: true, partitionKey: key })).toBeNull();
    expect(cookieCoordinateKey({ ...base, partitionKeyOpaque: false })).toBeNull();
    for (const topLevelSite of ["invalid", "https://example.org/a", "file://example.org", "https://example.org:444"]) {
      expect(cookieCoordinateKey({ ...base, partitionKey: { ...key, topLevelSite } })).toBeNull();
    }
  });
});

describe("Google exclusions", () => {
  it.each(["SIDCC", "__Secure-1PSIDCC", "__Secure-3PSIDCC", "__Secure-STRP", "AEC"])(
    "excludes only %s at Google global and regional domain boundaries",
    (name) => {
      expect(isGoogleSourceBoundCookie(name, "google.com")).toBe(true);
      expect(isGoogleSourceBoundCookie(name, ".Accounts.GOOGLE.COM.")).toBe(true);
      expect(isGoogleSourceBoundCookie(name, ".google.com.hk")).toBe(true);
      expect(isGoogleSourceBoundCookie(name, "www.google.co.jp")).toBe(true);
      expect(isGoogleSourceBoundCookie(name, "google.co.uk")).toBe(true);
      expect(isGoogleSourceBoundCookie(name, "notgoogle.com")).toBe(false);
      expect(isGoogleSourceBoundCookie(name, "google.com.example.com")).toBe(false);
      expect(isGoogleSourceBoundCookie(name, "google.appspot.com")).toBe(false);
      expect(isGoogleSourceBoundCookie(name.toLowerCase(), ".google.com")).toBe(false);
    },
  );
});
