import { describe, expect, it } from "vitest";
import { toAppProxySettings, toEffectiveAiProxySettings } from "./network-bootstrap";

describe("startup proxy settings", () => {
  const settings = {
    proxy: "http://127.0.0.1:8080",
    proxyBypassRules: "localhost",
    aiProxy: "http://127.0.0.1:8081",
    aiProxyBypassRules: "*.internal",
  };

  it("maps the application proxy and its bypass rules", () => {
    expect(toAppProxySettings(settings)).toEqual({
      httpProxyUrl: settings.proxy,
      httpProxyBypassRules: settings.proxyBypassRules,
    });
  });

  it("uses the dedicated AI proxy and its own bypass rules when configured", () => {
    expect(toEffectiveAiProxySettings(settings)).toEqual({
      httpProxyUrl: settings.aiProxy,
      httpProxyBypassRules: settings.aiProxyBypassRules,
    });
  });

  it.each(["", " \t "])("inherits the application proxy when the AI proxy is %j", (aiProxy) => {
    expect(toEffectiveAiProxySettings({ ...settings, aiProxy })).toEqual(toAppProxySettings(settings));
  });
});
