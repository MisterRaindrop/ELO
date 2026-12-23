import { describe, expect, it } from "vitest";
import {
  applyClaudeMcpInstall,
  applyClaudeMcpUninstall,
  applyCodexMcpInstall,
  applyCodexMcpUninstall,
  inspectClaudeMcpConfig,
  inspectCodexMcpConfig,
  type ManagedMcpEntry,
  type McpConfigEdit,
} from "./config-editor";

const expected = {
  command: "/Users/alice/.moshi/bin/moshi-mcp-stdio",
  args: ["--profile", "stable"],
  profile: "stable",
} satisfies ManagedMcpEntry;

const legacyUrl = "http://127.0.0.1:42341/mcp";
const secret = "do-not-include-this-secret";
const otherProfile = { ...expected, profile: "dev", args: ["--profile", "dev"] };

function edited(result: McpConfigEdit): string {
  expect(result.ok).toBe(true);
  if (!result.ok || result.text === null) throw new Error("Expected edited text");
  return result.text;
}

describe("Claude MCP config", () => {
  it("round-trips a Claude user configuration while preserving unrelated JSON bytes", () => {
    const raw = [
      "{",
      '    "numStartups": 39,',
      '    "cachedNumericId": 9223372036854775807,',
      '    "projects": {',
      '        "/Users/alice/repo": { "allowedTools": [], "mcpServers": { "moshi": null } }',
      "    },",
      '    "mcpServers": {',
      '        "github": { "type": "http", "url": "https://example.test/mcp" },',
      '        "local": { "command": "/bin/example", "args": ["literal ] { \\""] }',
      "    },",
      '    "hasCompletedOnboarding": true',
      "}",
      "",
    ].join("\r\n");
    const installed = edited(applyClaudeMcpInstall(raw, expected));
    expect(installed).toContain('\r\n        "moshi": {\r\n            "type": "stdio",');
    expect(installed.replaceAll("\r\n", "")).not.toContain("\n");
    expect(installed).toMatch(/\r\n$/u);
    const { moshi, ...otherServers } = JSON.parse(installed).mcpServers;
    expect(moshi).toEqual({ type: "stdio", command: expected.command, args: expected.args });
    expect(otherServers).toEqual(JSON.parse(raw).mcpServers);
    expect(inspectClaudeMcpConfig(installed, expected)).toEqual({ state: "installed" });
    expect(edited(applyClaudeMcpInstall(installed, expected))).toBe(installed);
    expect(edited(applyClaudeMcpUninstall(installed, expected))).toBe(raw);
  });

  it("creates absent configs, preserves an empty map, and keeps an existing no-newline style", () => {
    expect(inspectClaudeMcpConfig(null, expected)).toEqual({ state: "not_installed" });
    expect(applyClaudeMcpUninstall(null, expected)).toEqual({ ok: true, text: null });
    const raw = '\uFEFF{\n\t"projects": {},\n\t"mcpServers": {}\n}';
    const installed = edited(applyClaudeMcpInstall(raw, expected));
    expect(installed).toMatch(/^\uFEFF\{[\s\S]*\}$/u);
    expect(edited(applyClaudeMcpUninstall(installed, expected))).toBe(raw);
    const created = edited(applyClaudeMcpInstall(null, expected));
    expect(created).toContain('\n  "mcpServers"');
    expect(JSON.parse(edited(applyClaudeMcpUninstall(created, expected))).mcpServers).toEqual({});
    expect(JSON.parse(edited(applyClaudeMcpInstall('{"projects":{}}', expected))).projects).toEqual({});
  });

  it.each(["", " \r\n\t", "\uFEFF "])("treats blank JSON %j as an unconfigured client", raw => {
    expect(inspectClaudeMcpConfig(raw, expected)).toEqual({ state: "not_installed" });
    expect(applyClaudeMcpUninstall(raw, expected)).toEqual({ ok: true, text: raw });
    expect(applyClaudeMcpInstall(raw, expected)).toEqual(applyClaudeMcpInstall(null, expected));
  });

  it.each([
    ["[]", "root array"],
    ["null", "null root"],
    ['{"mcpServers":null}', "null servers"],
    ['{"mcpServers": []}', "server array"],
    ['{"mcpServers":{"moshi":{},"m\\u006fshi":{}}}', "ambiguous server"],
    ['{"mcpServers":{},"mcpServers":{}}', "ambiguous server map"],
    ['{"mcpServers":{"moshi":{"command":"x","command":"y"}}}', "ambiguous command"],
    ['{"mcpServers": {"moshi":', "truncated JSON"],
  ])("refuses malformed or ambiguous input %s (%s)", (raw) => {
    expect(inspectClaudeMcpConfig(raw, expected).state).toBe("parse_error");
    expect(applyClaudeMcpInstall(raw, expected, { force: true })).toMatchObject({ ok: false, reason: "parse_error" });
    expect(applyClaudeMcpUninstall(raw, expected)).toMatchObject({ ok: false, reason: "parse_error" });
  });

  it("migrates an old stdio path and detects a different profile", () => {
    const entry = { type: "stdio", command: "/old/location/moshi-mcp-stdio", args: expected.args };
    const old = JSON.stringify({ mcpServers: { moshi: entry, other: { command: "other" } } });
    expect(inspectClaudeMcpConfig(old, expected).state).toBe("outdated");
    expect(inspectClaudeMcpConfig(edited(applyClaudeMcpInstall(old, expected)), expected).state).toBe("installed");
    expect(JSON.parse(edited(applyClaudeMcpUninstall(old, expected))).mcpServers).toEqual({ other: { command: "other" } });

    expect(inspectClaudeMcpConfig(old, otherProfile)).toEqual({ state: "other_profile", detectedProfile: "stable" });
    expect(applyClaudeMcpInstall(old, otherProfile)).toMatchObject({ ok: false, reason: "other_profile", needsConfirmation: true });
    expect(applyClaudeMcpUninstall(old, otherProfile)).toMatchObject({ ok: false, reason: "other_profile" });
    expect(inspectClaudeMcpConfig(edited(applyClaudeMcpInstall(old, otherProfile, { force: true })), otherProfile).state).toBe("installed");
  });

  it("requires endpoint ownership to migrate HTTP and never shows credentials in a conflict", () => {
    const raw = JSON.stringify({
      mcpServers: { moshi: { type: "http", url: legacyUrl, headers: { Authorization: "Bearer " + secret } } },
    });
    for (const url of [undefined, "http://127.0.0.1:42342/mcp"]) {
      const result = inspectClaudeMcpConfig(raw, expected, url);
      expect(result.state).toBe("conflict");
      expect(result.existingSummary).toBeDefined();
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(applyClaudeMcpUninstall(raw, expected, { knownHostedUrl: url })).toMatchObject({ ok: false, reason: "conflict" });
      expect(applyClaudeMcpInstall(raw, expected, { knownHostedUrl: url })).toMatchObject({ ok: false, needsConfirmation: true });
    }
    const options = { knownHostedUrl: legacyUrl };
    expect(inspectClaudeMcpConfig(raw, expected, legacyUrl).state).toBe("outdated");
    expect(edited(applyClaudeMcpUninstall(raw, expected, options))).toBe('{"mcpServers":{}}');
    expect(edited(applyClaudeMcpInstall(raw, expected, options))).not.toContain(secret);
  });
});

describe("Codex MCP config", () => {
  const prefix = [
    "# Codex settings",
    'model = "gpt-5 [preview] # still model"',
    'notify = ["say", "finished", # keep this',
    "  'file[0]#text',",
    "]",
    'instructions = """',
    "[mcp_servers.moshi]",
    'command = "text, not a setting"',
    'Continue \\',
    '  here """',
    "notes = '''",
    "[mcp_servers.moshi.http_headers]",
    "Literal text with # and [brackets]",
    "'''",
    "numbers = { hex = 0xdead_beef, oct = 0o755, binary = 0b101, float = -2.0e+03 }",
    "dates = [1979-05-27 07:32:00Z, 2024-02-29, 07:32:00.123]",
    "",
    "[mcp_servers.other]",
    "command = '/other/a#b'",
    "",
  ].join("\r\n") + "\r\n";
  const legacySection = [
    '[mcp_servers."moshi"] # preserve this comment',
    'url = "' + legacyUrl + '"',
    "# preserve standalone notes",
    "[mcp_servers.'moshi'.http_headers]",
    'Authorization = "Bearer ' + secret + '"',
    "",
  ].join("\r\n") + "\r\n";
  const suffix = [
    '[[hooks.extra]]',
    'name = "one"',
    '[hooks.extra.config]',
    'welcome = { sequence = [',
    '    1, 2',
    '] }',
    '[[hooks.extra]]',
    'name = "two"',
    '[mcp_servers."moshi.alt"]',
    'command = "leave alone"',
    '',
  ].join("\r\n");
  const canonical = [
    "[mcp_servers.moshi]",
    'command = "' + expected.command + '"',
    'args = ["--profile", "stable"]',
    "",
  ].join("\r\n");
  const retained = "# preserve this comment\r\n# preserve standalone notes\r\n\r\n";

  it("migrates quoted headers and child tables while preserving multiline values and all unrelated bytes", () => {
    const raw = prefix + legacySection + suffix;
    const options = { knownHostedUrl: legacyUrl };
    const conflict = inspectCodexMcpConfig(raw, expected);
    expect(conflict).toEqual({ state: "conflict", existingSummary: expect.any(String) });
    expect(JSON.stringify(conflict)).not.toContain(secret);
    expect(inspectCodexMcpConfig(raw, expected, legacyUrl).state).toBe("outdated");
    const installed = edited(applyCodexMcpInstall(raw, expected, options));
    expect(installed).toBe(prefix + canonical + retained + suffix);
    expect(inspectCodexMcpConfig(installed, expected).state).toBe("installed");
    expect(edited(applyCodexMcpInstall(installed, expected))).toBe(installed);
    expect(edited(applyCodexMcpUninstall(installed, expected))).toBe(prefix + retained + suffix);
    expect(edited(applyCodexMcpUninstall(raw, expected, options))).toBe(prefix + retained + suffix);
  });

  it.each([
    ['mcp_servers."moshi".url = "' + legacyUrl + '"\n'
      + 'mcp_servers.moshi.http_headers = { Authorization = "Bearer ' + secret + '" }\n', ""],
    ['[mcp_servers]\nmoshi = { url = "' + legacyUrl + '", http_headers.Authorization = "Bearer ' + secret + '" }\n',
      "[mcp_servers]\n"],
    ['[mcp_servers]\nmoshi.url = "' + legacyUrl + '"\nmoshi.http_headers.Authorization = "Bearer ' + secret + '"\n',
      "[mcp_servers]\n"],
  ])("edits dotted or inline entries without swallowing root keys or sibling tables", (legacy, remainder) => {
    const root = "# keep root\nmodel = 'gpt'\n";
    const other = "[mcp_servers.other]\ncommand = 'example'\n";
    const raw = root + legacy + other;
    expect(inspectCodexMcpConfig(raw, expected, legacyUrl).state).toBe("outdated");
    const options = { knownHostedUrl: legacyUrl };
    expect(edited(applyCodexMcpUninstall(raw, expected, options))).toBe(root + remainder + other);
    const installed = edited(applyCodexMcpInstall(raw, expected, options));
    expect(installed).toBe(root + remainder + other + canonical.replaceAll("\r\n", "\n"));
  });

  it("preserves other-profile and custom entries unless install is forced", () => {
    const raw = canonical + '[mcp_servers.moshi.env]\r\nTOKEN = "' + secret + '"\r\n' + suffix;
    expect(inspectCodexMcpConfig(raw, otherProfile)).toEqual({ state: "other_profile", detectedProfile: "stable" });
    expect(applyCodexMcpInstall(raw, otherProfile)).toMatchObject({ ok: false, reason: "other_profile", needsConfirmation: true });
    expect(applyCodexMcpUninstall(raw, otherProfile)).toMatchObject({ ok: false, reason: "other_profile" });
    const switched = edited(applyCodexMcpInstall(raw, otherProfile, { force: true }));
    expect(switched).not.toContain(secret);
    expect(edited(applyCodexMcpUninstall(switched, otherProfile))).toBe(suffix);

    const custom = "mcp_servers.moshi.command = 'custom'\n# keep whole file\n";
    expect(inspectCodexMcpConfig(custom, expected).state).toBe("conflict");
    expect(applyCodexMcpInstall(custom, expected)).toMatchObject({ ok: false, reason: "conflict", needsConfirmation: true });
    expect(applyCodexMcpUninstall(custom, expected)).toMatchObject({ ok: false, reason: "conflict" });
    expect(edited(applyCodexMcpInstall(custom, expected, { force: true })).startsWith("# keep whole file\n")).toBe(true);
  });

  it.each([
    'mcp_servers = { moshi = { command = "custom" }, other = {} }',
    '[[mcp_servers]]\nmoshi = "custom"',
    "[mcp_servers.moshi]\n[mcp_servers.'moshi']",
    "mcp_servers.moshi.url = 'old'\n[mcp_servers.moshi]",
    '[other]\ninvalid = "\\q"\n',
    "[other]\ninvalid = '''unclosed",
    "[other]\ninvalid = [1 2]\n",
    "[other]\ninvalid = { a = 'x', }\n",
    "[other]\ninvalid = 1__0\n",
    'invalid = "x" # NUL' + "\0",
  ])("fails closed on invalid or unsupported layouts %s", (raw) => {
    expect(inspectCodexMcpConfig(raw, expected).state).toBe("parse_error");
    expect(applyCodexMcpInstall(raw, expected, { force: true })).toMatchObject({ ok: false, reason: "parse_error" });
    expect(applyCodexMcpUninstall(raw, expected)).toMatchObject({ ok: false, reason: "parse_error" });
  });

  it("quotes a path containing TOML metacharacters and preserves an unterminated comment line", () => {
    const entry = { ...expected, command: '/my "folder"/名\t[dir]#/moshi-mcp-stdio' };
    const noNewline = "# no trailing newline";
    const installed = edited(applyCodexMcpInstall(noNewline, entry));
    expect(installed.startsWith(noNewline + "\n")).toBe(true);
    expect(inspectCodexMcpConfig(installed, entry).state).toBe("installed");
    expect(inspectCodexMcpConfig(null, entry)).toEqual({ state: "not_installed" });
    expect(applyCodexMcpUninstall(null, entry)).toEqual({ ok: true, text: null });
  });
});
