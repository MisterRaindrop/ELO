import { describe, expect, it } from "vitest";
import {
  buildConfiguredProxyEnv,
  formatNoProxyValue,
  getProxyBypassRulesFromEnvironment,
  getProxyUrlFromEnvironment,
  normalizeProxyBypassRules,
  normalizeProxyUrl,
  parseChromiumProxyDirective,
  redactProxyUrl,
} from "./network-proxy";

describe("network-proxy", () => {
  it("normalizes supported proxy URLs including socks5h and HTTP(S) credentials", () => {
    expect(normalizeProxyUrl("")).toEqual({ ok: true, value: "" });
    expect(normalizeProxyUrl("  http://127.0.0.1:7890/  ")).toEqual({ ok: true, value: "http://127.0.0.1:7890" });
    expect(normalizeProxyUrl("https://user:pass@proxy.example.com:8443")).toEqual({
      ok: true,
      value: "https://user:pass@proxy.example.com:8443",
    });
    expect(normalizeProxyUrl("socks://127.0.0.1:1080")).toEqual({ ok: true, value: "socks://127.0.0.1:1080" });
    expect(normalizeProxyUrl("socks4://127.0.0.1:1080")).toEqual({ ok: true, value: "socks4://127.0.0.1:1080" });
    expect(normalizeProxyUrl("socks5://127.0.0.1:1080")).toEqual({ ok: true, value: "socks5://127.0.0.1:1080" });
    expect(normalizeProxyUrl("socks5h://proxy.local:1080")).toEqual({
      ok: true,
      value: "socks5h://proxy.local:1080",
    });
  });

  it("rejects invalid proxy URLs and authenticated SOCKS URLs with structured failure codes", () => {
    expect(normalizeProxyUrl("127.0.0.1:7890")).toMatchObject({ ok: false, code: "invalid" });
    expect(normalizeProxyUrl("http://a b:1")).toMatchObject({ ok: false, code: "invalid" });
    expect(normalizeProxyUrl("ftp://proxy.local:21")).toMatchObject({ ok: false, code: "unsupportedProtocol" });
    expect(normalizeProxyUrl("http://")).toMatchObject({ ok: false, code: "invalid" });
    expect(normalizeProxyUrl(`http://${"a".repeat(2050)}.local`)).toMatchObject({ ok: false, code: "tooLong" });
    expect(normalizeProxyUrl("socks5://user:pass@127.0.0.1:1080")).toMatchObject({
      ok: false,
      code: "socksCredentialsUnsupported",
    });
    expect(normalizeProxyUrl("socks5h://user:pass@proxy.local:1080")).toMatchObject({
      ok: false,
      code: "socksCredentialsUnsupported",
    });
  });

  it("normalizes bypass rules and translates Chromium wildcards into curl-compatible NO_PROXY syntax", () => {
    expect(normalizeProxyBypassRules("localhost, 127.0.0.1;\n *.internal \n")).toBe("localhost;127.0.0.1;*.internal");
    expect(formatNoProxyValue("*.internal;corp.local;<local>;<-loopback>", { includeLoopback: true })).toBe(
      ".internal,corp.local,localhost,127.0.0.1,::1",
    );
    expect(formatNoProxyValue("localhost, *.internal, *", { includeLoopback: false })).toBe("localhost,.internal,*");
  });

  it("builds child proxy env with translated NO_PROXY and loopback bypass rules by default", () => {
    expect(buildConfiguredProxyEnv({ httpProxyUrl: "", httpProxyBypassRules: "*.internal" })).toEqual({});
    expect(
      buildConfiguredProxyEnv({ httpProxyUrl: "http://127.0.0.1:7890", httpProxyBypassRules: "*.internal, corp.local" }),
    ).toEqual({
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      ALL_PROXY: "http://127.0.0.1:7890",
      http_proxy: "http://127.0.0.1:7890",
      https_proxy: "http://127.0.0.1:7890",
      all_proxy: "http://127.0.0.1:7890",
      NO_PROXY: ".internal,corp.local,localhost,127.0.0.1,::1",
      no_proxy: ".internal,corp.local,localhost,127.0.0.1,::1",
    });
  });

  it("parses Chromium resolveProxy directives cleanly", () => {
    expect(parseChromiumProxyDirective("DIRECT")).toBeUndefined();
    expect(parseChromiumProxyDirective("PROXY 127.0.0.1:7890; DIRECT")).toBe("http://127.0.0.1:7890");
    expect(parseChromiumProxyDirective("HTTPS proxy.corp:8443")).toBe("https://proxy.corp:8443");
    expect(parseChromiumProxyDirective("SOCKS5 127.0.0.1:1080")).toBe("socks5://127.0.0.1:1080");
    expect(parseChromiumProxyDirective("SOCKS 127.0.0.1:1080")).toBe("socks4://127.0.0.1:1080");
    expect(parseChromiumProxyDirective("SOCKS4 127.0.0.1:1080")).toBe("socks4://127.0.0.1:1080");
  });

  it("reads environment proxy variables in precedence order and redacts credentials", () => {
    expect(getProxyUrlFromEnvironment({ HTTP_PROXY: "http://a:1", HTTPS_PROXY: "http://b:2" })).toEqual({
      ok: true,
      value: "http://b:2",
    });
    expect(getProxyBypassRulesFromEnvironment({ NO_PROXY: "localhost, *.corp" })).toBe("localhost;*.corp");
    expect(redactProxyUrl("http://alice:secret@proxy.local:8080")).toBe("http://***:***@proxy.local:8080");
    expect(redactProxyUrl("http://proxy.local:8080")).toBe("http://proxy.local:8080");
  });
});
