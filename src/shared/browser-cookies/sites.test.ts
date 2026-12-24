import { describe, expect, it } from "vitest";
import { resolveBrowserAddressInput } from "../surface-workbench";
import {
  cookieDomainMatchesAuthorizedHost,
  cookieImportSite,
  extractEligibleHttpsHost,
  isEligibleExternalCookieHost,
  MAX_COOKIE_IMPORT_HOSTS,
  normalizeCookieDomain,
  parseAuthorizedHosts,
} from "./sites";

describe("cookie import hosts", () => {
  it("normalizes domain notation and case", () => {
    expect(normalizeCookieDomain(" .Login.Example.COM. ")).toBe("login.example.com");
  });

  it.each(["", ".", " ", "a b", "a/b", "a\\b", "a:80", "a?b", "a#b", "a@b", "a\0b", "a".repeat(254)])(
    "rejects malformed host %j",
    (host) => {
      expect(normalizeCookieDomain(host)).toBeNull();
    },
  );

  it.each([
    "localhost",
    "x.localhost.",
    "0.0.0.0",
    "127.0.0.1",
    "192.0.2.1",
    "[::1]",
    "intranet",
    "co.uk",
    "github.io",
  ])("excludes ineligible host %s", (host) => {
    expect(isEligibleExternalCookieHost(host)).toBe(false);
  });

  it("extracts the committed HTTPS hostname without port, path, query or fragment", () => {
    expect(extractEligibleHttpsHost("https://Login.Example.com:8443/path?x=1#top")).toBe("login.example.com");
    for (const url of [undefined, "", "not a URL", "http://a.test", "https://127.1", "https://[::1]", "file:///x"]) {
      expect(extractEligibleHttpsHost(url)).toBeNull();
    }
  });

  it("keeps tenants on private suffixes separate and rejects bare suffixes", () => {
    expect(cookieImportSite(".LOGIN.example.co.uk")).toBe("example.co.uk");
    expect(cookieImportSite("x.user.github.io")).toBe("user.github.io");
    expect(cookieImportSite("another.github.io")).toBe("another.github.io");
    expect(cookieImportSite("github.io")).toBeNull();
    expect(cookieImportSite("co.uk")).toBeNull();
  });

  it("requires a label boundary and a domain cookie to grant a parent match", () => {
    const matches = cookieDomainMatchesAuthorizedHost;
    expect(matches("example.com", "example.com", false)).toBe(true);
    expect(matches(".example.com", "example.com", false)).toBe(true);
    expect(matches("example.com", "a.example.com", true)).toBe(false);
    expect(matches(".example.com", "a.example.com", false)).toBe(false);
    expect(matches(".example.com", "a.example.com", true)).toBe(true);
    expect(matches(".example.com", "notexample.com", true)).toBe(false);
    expect(matches(".a.example.com", "b.example.com", true)).toBe(false);
  });
});

describe("selected hosts", () => {
  it("sorts and deduplicates normalized names before counting distinct hosts", () => {
    expect(parseAuthorizedHosts(["b.test", ".A.test.", "a.test"], 2)).toEqual({
      ok: true,
      hosts: ["a.test", "b.test"],
    });
  });

  it("rejects the entire selection when absent, empty or partially invalid", () => {
    for (const input of [null, undefined, [], "example.com", [1], ["a.test", null], ["a.test", "localhost"]]) {
      expect(parseAuthorizedHosts(input).ok).toBe(false);
    }
  });

  it("enforces distinct host and raw entry limits independently", () => {
    const hosts = Array.from({ length: MAX_COOKIE_IMPORT_HOSTS }, (_, i) => "host" + i + ".test");
    expect(parseAuthorizedHosts(hosts).ok).toBe(true);
    expect(parseAuthorizedHosts([...hosts, "extra.test"]).ok).toBe(false);
    expect(parseAuthorizedHosts(Array(1000).fill("a.test")).ok).toBe(true);
    expect(parseAuthorizedHosts(Array(1001).fill("a.test")).ok).toBe(false);
  });
});

describe("resolveBrowserAddressInput", () => {
  it("defaults public domains to https:// and local/LAN/IP hosts to http://", () => {
    expect(resolveBrowserAddressInput("www.google.com")).toBe("https://www.google.com");
    expect(resolveBrowserAddressInput("gitlab.company.com/users/sign_in")).toBe("https://gitlab.company.com/users/sign_in");
    expect(resolveBrowserAddressInput("localhost:5173")).toBe("http://localhost:5173");
    expect(resolveBrowserAddressInput("127.0.0.1:8080/app")).toBe("http://127.0.0.1:8080/app");
    expect(resolveBrowserAddressInput("192.168.1.20:3000")).toBe("http://192.168.1.20:3000");
    expect(resolveBrowserAddressInput("[::1]:3000")).toBe("http://[::1]:3000");
    expect(resolveBrowserAddressInput("devbox.local:8000")).toBe("http://devbox.local:8000");
    expect(resolveBrowserAddressInput("intranet:9000")).toBe("http://intranet:9000");
    expect(resolveBrowserAddressInput("http://example.com")).toBe("http://example.com");
    expect(resolveBrowserAddressInput("https://localhost:5173")).toBe("https://localhost:5173");
    expect(resolveBrowserAddressInput("about:blank")).toBe("about:blank");
    expect(resolveBrowserAddressInput("   ")).toBe("");
  });
});
