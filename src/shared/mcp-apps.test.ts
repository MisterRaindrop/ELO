import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  buildSandboxedMcpAppHtml,
  extractMcpAppDescriptor,
  MCP_APP_MIME_TYPE,
  MCP_APP_SANDBOX_ATTR,
  parseMcpAppBridgeMessage,
  requiresMcpAppApproval,
} from "./mcp-apps";

const context = { serverName: "weather", toolName: "dashboard" };
const uri = "ui://weather/forecast";
const result = {
  _meta: { ui: { resourceUri: uri, title: "Weather", declaredReadOnlyTools: ["get_forecast", 2, "get_forecast"], height: 360 } },
};
const descriptor = extractMcpAppDescriptor(result, context)!;

describe("MCP App descriptors", () => {
  it("extracts UI metadata when the HTML still needs to be fetched", () => {
    expect(descriptor).toEqual({
      id: expect.any(String), ...context, resourceUri: uri, title: "Weather",
      html: "", declaredReadOnlyTools: ["get_forecast"], height: 360,
    });
    expect(extractMcpAppDescriptor(result, { ...context, serverName: "other" })?.id).not.toBe(descriptor.id);
  });

  it("uses an embedded HTML resource and binds it to an explicit reference", () => {
    const embedded = { type: "resource", resource: { uri, mimeType: MCP_APP_MIME_TYPE, text: "<p>Forecast</p>" } };
    expect(extractMcpAppDescriptor({ content: [embedded] }, context)).toMatchObject({
      resourceUri: uri, html: "<p>Forecast</p>", declaredReadOnlyTools: [], title: "dashboard",
    });
    expect(extractMcpAppDescriptor({ ...result, content: [
      { ...embedded, resource: { ...embedded.resource, uri: "ui://other/app", text: "Other" } },
      embedded,
    ] }, context)?.html).toBe("<p>Forecast</p>");
    expect(extractMcpAppDescriptor({ ...result, content: [
      { ...embedded, resource: { ...embedded.resource, uri: "ui://other/app" } },
    ] }, context)?.html).toBe("");
  });

  it("supports MCP Apps profiled MIME and base64 resources", () => {
    const resource = { uri, mimeType: "text/html;profile=mcp-app", blob: "PHI+w6k8L3I+" };
    expect(extractMcpAppDescriptor({ content: [{ type: "resource", resource }] }, context)?.html).toBe("<r>é</r>");
    expect(extractMcpAppDescriptor({ _meta: { "ui/resourceUri": uri } }, context)?.resourceUri).toBe(uri);
  });

  it.each(["https://weather/view", "ui://", "ui://?view", "ui://user@weather", "ui://weather/a\\b", "ui://weather/%zz", "ui://weather/<view>"])(
    "rejects the invalid UI URI %s",
    (resourceUri) => {
      expect(extractMcpAppDescriptor({ _meta: { ui: { resourceUri } } }, context)).toBeNull();
    },
  );

  it("rejects unrelated or malformed result content", () => {
    expect(extractMcpAppDescriptor({ content: [{ type: "text", text: "ui://weather/app" }] }, context)).toBeNull();
    expect(extractMcpAppDescriptor({ content: [{ type: "resource", resource: { uri, mimeType: "text/html", text: "X" } }] }, context)).toBeNull();
    expect(extractMcpAppDescriptor(null, context)).toBeNull();
  });
});

describe("MCP App iframe requests", () => {
  const nonce = "app-nonce";
  const parse = (request: Record<string, unknown>) =>
    parseMcpAppBridgeMessage({ nonce, id: "1", ...request }, nonce, descriptor);

  it("verifies the nonce and clamps finite resize requests", () => {
    expect(parse({ kind: "resize", height: 300, nonce: "other" })).toBeNull();
    expect(parseMcpAppBridgeMessage({ kind: "resize", height: 300, nonce: "" }, "", descriptor)).toBeNull();
    expect(parse({ kind: "resize", height: Number.NaN })).toBeNull();
    expect(parse({ kind: "resize", height: 121.5 })).toEqual({ kind: "resize", nonce, height: 121.5 });
    expect(parse({ kind: "resize", height: 8000 })).toEqual({ kind: "resize", nonce, height: 2000 });
    const request = parseMcpAppBridgeMessage({ kind: "resize", height: 10, nonce }, nonce, descriptor);
    expect(request).toEqual({ kind: "resize", nonce, height: 120 });
    expect(requiresMcpAppApproval(request!)).toBe(false);
  });

  it("uses the descriptor and ignores iframe-provided read-only hints", () => {
    const read = parse({ kind: "call-tool", toolName: "get_forecast", args: { days: 2 }, isReadOnly: false })!;
    const write = parse({ kind: "call-tool", toolName: "change_forecast", args: {}, isReadOnly: true })!;
    expect(read).toMatchObject({ isReadOnly: true });
    expect(write).toMatchObject({ isReadOnly: false });
    expect(requiresMcpAppApproval(read)).toBe(false);
    expect(requiresMcpAppApproval(write)).toBe(true);
    expect(parse({ kind: "call-tool", toolName: "get_forecast", args: [] })).toBeNull();
    expect(parse({ kind: "call-tool", toolName: "get_forecast", id: "", args: {} })).toBeNull();
  });

  it.each(["javascript:alert(1)", "https:\\example.com", "//example.com", "https:///example.com", "file:///etc/hosts"])(
    "rejects unsafe link %s",
    (url) => expect(parse({ kind: "open-link", url })).toBeNull(),
  );

  it.each(["../report.txt", "dir/report.txt", "dir\\report.txt", "a..b", ".", "report.txt:payload"])(
    "rejects unsafe file name %s",
    (filename) => expect(parse({ kind: "save-file", filename, mimeType: "text/plain", sizeBytes: 2 })).toBeNull(),
  );

  it("always gates writing chat messages, opening links and saving files", () => {
    for (const request of [
      parse({ kind: "post-message", text: "Forecast" }),
      parse({ kind: "open-link", url: "https://weather.example/forecast?q=day" }),
      parse({ kind: "save-file", filename: "report.txt", mimeType: "text/plain", sizeBytes: 2 }),
    ]) {
      expect(request).not.toBeNull();
      expect(requiresMcpAppApproval(request!)).toBe(true);
    }
    expect(parse({ kind: "save-file", filename: "report.txt", mimeType: "text/plain", sizeBytes: -1 })).toBeNull();
  });
});

describe("sandboxed app HTML", () => {
  it("installs the host CSP first, strips embedded pragmas and preserves app HTML", () => {
    const html = buildSandboxedMcpAppHtml(
      '<!DOCTYPE html><html lang="en"><head><meta content="connect-src * >" HTTP-EQUIV=Content-Security-Policy>' +
      '<!---><BASE href="https://example.com?x=>"><meta http-equiv=refresh content="0;url=https://example.com">' +
      '<meta name="viewport" content="width=device-width"><script>const literal = "<base>";</script></head>' +
      '<body class="forecast"><p>Hello</p></body></html>',
      { theme: "dark", nonce: "app-nonce" },
    );
    expect(MCP_APP_SANDBOX_ATTR).toBe("allow-scripts");
    expect(html.match(/content-security-policy/ig)).toHaveLength(1);
    for (const directive of [
      "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
      "img-src data: blob:", "font-src data:", "connect-src 'none'", "form-action 'none'",
      "base-uri 'none'", "object-src 'none'",
    ]) expect(html).toContain(directive + ";");
    expect(html.indexOf("Content-Security-Policy")).toBeLessThan(html.indexOf("<script"));
    expect(html).not.toMatch(/connect-src \*|<base href|http-equiv=refresh/i);
    expect(html).toContain('const literal = "<base>";');
    expect(html).toContain('<body class="forecast"><p>Hello</p>');
    expect(html).toContain('<meta name="viewport"');
    expect(html).toContain("--mcp-app-background");
    expect(html).toContain("color-scheme:dark");
  });

  it("correlates replies with the parent and safely embeds the nonce", async () => {
    const nonce = '</script><script data-marker="unsafe">';
    const html = buildSandboxedMcpAppHtml("<p>App</p>", { theme: "light", nonce });
    expect(html).not.toContain(nonce);
    const source = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)?.[1];
    expect(source).toBeDefined();
    const host = { postMessage: vi.fn() };
    const handlers = new Map<string, (event: unknown) => void>();
    const window = {
      parent: host,
      addEventListener: (name: string, handler: (event: unknown) => void) => handlers.set(name, handler),
      mcpApp: undefined as { callTool(name: string): Promise<unknown> } | undefined,
    };
    runInNewContext(source!, { window, document: { addEventListener: vi.fn() }, setTimeout, clearTimeout });
    const reply = window.mcpApp!.callTool("get_forecast");
    expect(host.postMessage).toHaveBeenCalledWith(
      { kind: "call-tool", toolName: "get_forecast", args: {}, id: "1", nonce },
      "*",
    );
    const data = { kind: "response", id: "1", nonce, ok: true, result: "sun" };
    const onMessage = handlers.get("message")!;
    onMessage({ source: {}, data: { ...data, result: "wrong source" } });
    onMessage({ source: host, data: { ...data, nonce: "other", result: "wrong nonce" } });
    onMessage({ source: host, data });
    await expect(reply).resolves.toBe("sun");
  });
});
