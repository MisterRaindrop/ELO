import { chmod, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MobileWorkspaceTools } from "./mobile-workspace-tools";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function fixture(run = vi.fn(async (_file: string, _args: string[]) => ({ stdout: "" }))) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "moshi-mobile-workspace-")));
  roots.push(root);
  const claude = join(root, "claude.json"), codex = join(root, "codex.toml"), project = join(root, "workspace");
  const projectConfig = join(project, "test-mcp.json");
  await mkdir(project);
  const capabilities = ["remote-mcp:list", "remote-mcp:toggle", "remote-preview:ports", "mobile:diagnostics"];
  const tools = new MobileWorkspaceTools({ hubVersion: "test-version", now: () => 1_800_000_000_000,
    configPaths: { claude, codex, project: (path) => join(path, "test-mcp.json") }, run });
  return { tools, root, claude, codex, project, projectConfig, capabilities, run };
}

describe("mobile MCP settings", () => {
  it("lists JSON and TOML servers and keeps credentials and command arguments on the Mac", async () => {
    const f = await fixture();
    await writeFile(f.claude, JSON.stringify({ mcpServers: {
      docs: { type: "sse", url: "https://user:password@example.test/opaque-credential/api?key=secret#fragment", headers: { Authorization: "secret" } },
      local: { command: "/path/with spaces/mcp", args: ["--token", "argument-secret"] },
      malformed: null,
    }, projects: { [f.project]: { disabledMcpServers: ["local"] } }, account: { token: "another-secret" } }));
    await writeFile(f.codex, [
      '[mcp_servers."docs.server"] # comment',
      "url = 'https://codex.example.test/mcp'",
      "enabled = false # disabled",
      "",
      '[mcp_servers."docs.server".http_headers]',
      'Authorization = "private"',
      "",
      '[mcp_servers.cli]',
      'args = [',
      '  """A multiline value',
      '[mcp_servers.fake]',
      'command = "injected"',
      '  """,',
      ']',
      'command = "/opt/homebrew/bin/cli#literal" # comment',
      'enabled = true',
      "",
      '[unrelated]',
      'command = "ignored"',
    ].join("\n"));
    await writeFile(f.projectConfig, JSON.stringify({ mcpServers: {
      docs: { command: "project-docs" },
    } }));
    await mkdir(join(f.project, ".claude"));
    await writeFile(join(f.project, ".claude/settings.local.json"), JSON.stringify({ disabledMcpjsonServers: ["docs"] }));
    expect(await f.tools.mcpList({ projectPath: f.project })).toEqual({ servers: [
      { id: "docs", name: "docs", source: "claude", transport: "sse", commandOrUrl: "https://example.test", enabled: true },
      { id: "local", name: "local", source: "claude", transport: "stdio", commandOrUrl: "/path/with spaces/mcp", enabled: false },
      { id: "docs.server", name: "docs.server", source: "codex", transport: "http", commandOrUrl: "https://codex.example.test", enabled: false },
      { id: "cli", name: "cli", source: "codex", transport: "stdio", commandOrUrl: "/opt/homebrew/bin/cli#literal", enabled: true },
      { id: "docs", name: "docs", source: "project", transport: "stdio", commandOrUrl: "project-docs", enabled: false },
    ] });
    expect((await f.tools.mcpList({})).servers.map((server) => server.source)).not.toContain("project");
  });

  it("updates Claude's per-project disable lists without rewriting shared config or approving servers", async () => {
    const f = await fixture();
    const claude = { account: { preserved: true }, mcpServers: {
      first: { command: "one", args: ["literal"] },
      second: { command: "two" },
    }, projects: { [f.project]: { disabledMcpServers: ["first"], preserved: true } } };
    const project = { mcpServers: { project: { url: "https://example.test/mcp" } } };
    await writeFile(f.claude, JSON.stringify(claude), { mode: 0o640 });
    await writeFile(f.projectConfig, JSON.stringify(project));
    // Keep the original inode pinned so ext4 cannot recycle it on the second sequential atomic rewrite.
    const pinned = await open(f.claude, "r");
    try {
      const before = await stat(f.claude);
      expect(await Promise.all([
        f.tools.mcpToggle({ id: "first", enabled: true, source: "claude", projectPath: f.project }),
        f.tools.mcpToggle({ id: "second", enabled: false, source: "claude", projectPath: f.project }),
        f.tools.mcpToggle({ id: "project", enabled: false, source: "project", projectPath: f.project }),
      ])).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
      expect(JSON.parse(await readFile(f.claude, "utf8"))).toEqual({
        ...claude, projects: { [f.project]: { disabledMcpServers: ["second"], preserved: true } },
      });
      expect(JSON.parse(await readFile(f.projectConfig, "utf8"))).toEqual(project);
      const settings = join(f.project, ".claude/settings.local.json");
      expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ disabledMcpjsonServers: ["project"] });
      const after = await stat(f.claude);
      expect(after.ino).not.toBe(before.ino);
      expect(after.mode).toBe(before.mode);
      expect((await readdir(f.root)).sort()).toEqual(["claude.json", "workspace"]);
      expect((await f.tools.mcpList({ projectPath: f.project })).servers.map((server) => server.enabled)).toEqual([true, false, false]);
      expect(await f.tools.mcpToggle({ id: "project", enabled: true, source: "project", projectPath: f.project })).toEqual({ ok: true });
      expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ disabledMcpjsonServers: [] });
    } finally {
      await pinned.close();
    }
  });

  it("handles missing and malformed files independently and reports read-only configs", async () => {
    const f = await fixture();
    expect(await f.tools.mcpList({ projectPath: join(f.root, "missing") })).toEqual({ servers: [] });
    const toggle = { id: "example", source: "claude", enabled: false, projectPath: f.project };
    expect(await f.tools.mcpToggle(toggle)).toEqual({ ok: false, error: expect.stringMatching(/file was not found/u) });
    expect(await readdir(f.root)).toEqual(["workspace"]);
    await writeFile(f.claude, "{invalid JSON");
    await writeFile(f.codex, '[mcp_servers.docs]\ncommand = "docs"\n');
    expect(await f.tools.mcpList({ projectPath: f.project })).toMatchObject({ servers: [{ source: "codex", enabled: true }] });
    expect(await f.tools.mcpToggle(toggle)).toMatchObject({ ok: false, error: expect.stringMatching(/writable JSON/u) });
    expect(await f.tools.mcpToggle({ ...toggle, source: "codex" })).toMatchObject({ ok: false, error: expect.stringMatching(/read-only/u) });
    expect(await f.tools.mcpToggle({ ...toggle, source: "project", projectPath: undefined })).toMatchObject({ ok: false, error: expect.stringMatching(/select a project/iu) });
    await writeFile(f.claude, JSON.stringify({ mcpServers: { example: { command: "tool" } } }));
    await chmod(f.claude, 0o444);
    expect(await f.tools.mcpToggle(toggle)).toMatchObject({ ok: false, error: expect.stringMatching(/read-only/u) });
    expect(await f.tools.mcpToggle({ ...toggle, id: "__proto__" })).toMatchObject({ ok: false, error: expect.stringMatching(/server was not found/u) });
  });

  it("refuses invalid input and never follows a config symlink", async () => {
    const f = await fixture();
    const contents = JSON.stringify({ mcpServers: { example: { command: "tool" } } });
    await writeFile(f.claude, contents);
    await symlink(f.claude, f.projectConfig);
    const toggle = { id: "example", source: "project", projectPath: f.project, enabled: false };
    expect(await f.tools.mcpList({ projectPath: f.project })).toMatchObject({ servers: [{ source: "claude", enabled: true }] });
    expect(await f.tools.mcpToggle(toggle)).toMatchObject({ ok: false });
    expect(await readFile(f.claude, "utf8")).toBe(contents);
    await expect(f.tools.mcpList({ projectPath: f.project + "/../elsewhere" })).rejects.toThrow(/traversal/u);
    await expect(f.tools.mcpToggle({ ...toggle, id: "" })).rejects.toThrow(/server ID/u);
    await expect(f.tools.mcpToggle({ ...toggle, enabled: "false" })).rejects.toThrow(/enabled flag/u);
    await expect(f.tools.mcpToggle({ ...toggle, source: "other" })).rejects.toThrow(/config source/u);
  });
});

describe("mobile preview and diagnostics", () => {
  it("reports sorted loopback and wildcard TCP ports with process names", async () => {
    const run = vi.fn(async () => ({ stdout: [
      "p42", "cnode", "f1", "PTCP", "n*:6000", "f2", "PTCP", "n[::1]:6000",
      "f3", "PTCP", "n192.168.0.1:9000", "f4", "PTCP", "n*:443",
      "f5", "PTCP", "n0.0.0.0:5100", "f6", "PUDP", "n*:5200", "f7", "n*:5300",
      "f8", "PTCP", "n127.0.0.1:65536", "n127.0.0.999:6500", "n127.0.0.1:6666->127.0.0.1:6667",
      "p4", "cControlCenter", "f1", "PTCP", "n*:5000",
      "p9", "cPython", "f1", "PTCP", "n[::]:3000", "f2", "PTCP", "n[::1]:3100",
      "p20", "cdeno", "f9", "PTCP", "n127.0.0.2:4200", "nlocalhost:4300",
    ].join("\r\n") }));
    const f = await fixture(run);
    expect(await f.tools.previewPorts({ projectPath: f.project })).toEqual({ ports: [
      { port: 3000, process: "Python", pid: 9, url: "http://[::1]:3000", label: "Python · 3000" },
      { port: 3100, process: "Python", pid: 9, url: "http://[::1]:3100", label: "Python · 3100" },
      { port: 4200, process: "deno", pid: 20, url: "http://127.0.0.2:4200", label: "deno · 4200" },
      { port: 4300, process: "deno", pid: 20, url: "http://localhost:4300", label: "deno · 4300" },
      { port: 5100, process: "node", pid: 42, url: "http://127.0.0.1:5100", label: "node · 5100" },
      { port: 6000, process: "node", pid: 42, url: "http://127.0.0.1:6000", label: "node · 6000" },
    ] });
    expect(run).toHaveBeenCalledWith("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-FnP", "-Fc"]);
    await expect(f.tools.previewPorts({ projectPath: "relative" })).rejects.toThrow(/invalid project path/iu);
  });

  it("handles no listeners or missing lsof and surfaces genuine runner failures", async () => {
    const f = await fixture();
    f.run.mockRejectedValueOnce({ code: 1, stdout: "", stderr: "" });
    await expect(f.tools.previewPorts({})).resolves.toEqual({ ports: [] });
    f.run.mockRejectedValueOnce({ code: "ENOENT" });
    await expect(f.tools.previewPorts({})).resolves.toEqual({ ports: [] });
    f.run.mockRejectedValueOnce({ code: 1, stderr: "Permission denied" });
    await expect(f.tools.previewPorts({})).rejects.toThrow(/could not list/iu);
  });

  it("returns Hub and runtime diagnostics with current capabilities", async () => {
    const f = await fixture();
    expect(f.tools.diagnostics({}, f.capabilities)).toEqual({
      hubVersion: "test-version", uptimeSeconds: expect.any(Number), nodeVersion: process.version,
      platform: process.platform, capabilities: f.capabilities, timestamp: 1_800_000_000_000,
    });
    expect(f.tools.diagnostics({}).uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(() => f.tools.diagnostics([])).toThrow(/workspace request/u);
  });
});
