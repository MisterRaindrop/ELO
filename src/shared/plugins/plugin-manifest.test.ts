import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parsePluginManifest, pluginNeedsEagerStart, pluginNeedsResidentWorker, pluginRestartsOnCrash, resolvePluginSettings, validPluginSettingValue, type PluginSetting } from "./plugin-manifest";

const knowledge = JSON.parse(readFileSync(join(__dirname, "../../../plugins/knowledge/moshi-plugin.json"), "utf8")) as Record<string, unknown>;
const clone = (): Record<string, any> => JSON.parse(JSON.stringify(knowledge)) as Record<string, any>;

describe("plugin manifest", () => {
  it("accepts the knowledge plugin's manifest exactly as committed", () => {
    const parsed = parsePluginManifest(knowledge);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.manifest.contributes.panels[0]).toMatchObject({ placement: "global-sidebar", ui: "html" });
    expect(parsed.manifest.contributes.mcpTools.map((tool) => tool.name)).toContain("kb_generate_report");
    expect(parsed.manifest.contributes.schedules.map((schedule) => schedule.kind)).toEqual(["interval", "weekly"]);
    expect(pluginNeedsResidentWorker(parsed.manifest)).toBe(true);
    expect(parsed.manifest.idleShutdownMs).toBe(120_000);
    expect(pluginNeedsEagerStart(parsed.manifest)).toBe(false);
    expect(pluginRestartsOnCrash(parsed.manifest)).toBe(true);
    expect(pluginNeedsEagerStart({ ...parsed.manifest, idleShutdownMs: undefined })).toBe(true);
  });

  it("rejects idle timeouts outside the timer's supported integer range", () => {
    for (const idleShutdownMs of [0, -1, 1.5, Infinity, 2_147_483_648]) {
      expect(parsePluginManifest({ ...knowledge, idleShutdownMs }).ok).toBe(false);
    }
  });

  it("refuses unknown keys at every level", () => {
    const top = clone(); top.statusBarItems = [];
    expect(parsePluginManifest(top).ok).toBe(false);
    const contributes = clone(); contributes.contributes.statusBarItems = [];
    expect(parsePluginManifest(contributes).ok).toBe(false);
    const panel = clone(); panel.contributes.panels[0].preload = "x.js";
    expect(parsePluginManifest(panel).ok).toBe(false);
    const tool = clone(); tool.contributes.mcpTools[0].inputSchema.additionalProperties = true;
    expect(parsePluginManifest(tool).ok).toBe(false);
  });

  it("refuses a schedule whose command is not declared", () => {
    const manifest = clone();
    manifest.contributes.commands = manifest.contributes.commands.filter((command: { id: string }) => command.id !== "skills.discover");
    const parsed = parsePluginManifest(manifest);
    expect(parsed).toMatchObject({ ok: false });
    expect(!parsed.ok && parsed.error).toContain("skills.discover");
  });

  it("ties tools and settings to their capabilities", () => {
    const noMcp = clone(); noMcp.capabilities = noMcp.capabilities.filter((capability: { kind: string }) => capability.kind !== "mcp:provide");
    expect(parsePluginManifest(noMcp).ok).toBe(false);
    const noSettings = clone(); noSettings.capabilities = noSettings.capabilities.filter((capability: { kind: string }) => capability.kind !== "settings:own");
    expect(parsePluginManifest(noSettings).ok).toBe(false);
  });

  it("needs declared paths for remote:read and refuses unknown capabilities", () => {
    const bare = clone(); bare.capabilities = [{ kind: "remote:read" }];
    expect(parsePluginManifest(bare).ok).toBe(false);
    const relative = clone(); relative.capabilities[1] = { kind: "remote:read", paths: [".claude/**"] };
    expect(parsePluginManifest(relative).ok).toBe(false);
    const unknown = clone(); unknown.capabilities.push({ kind: "terminal:write" });
    expect(parsePluginManifest(unknown).ok).toBe(false);
    const paths = clone(); paths.capabilities[0] = { kind: "hosts:read", paths: ["/"] };
    expect(parsePluginManifest(paths).ok).toBe(false);
  });

  it("keeps entries inside the plugin and panels in the global sidebar", () => {
    const escape = clone(); escape.main = "../outside.mjs";
    expect(parsePluginManifest(escape).ok).toBe(false);
    const absolute = clone(); absolute.contributes.panels[0].entry = "/tmp/x.html";
    expect(parsePluginManifest(absolute).ok).toBe(false);
    const placement = clone(); placement.contributes.panels[0].placement = "workbench";
    expect(parsePluginManifest(placement).ok).toBe(false);
  });

  it("checks tool input schemas", () => {
    const required = clone(); required.contributes.mcpTools[1].inputSchema.required = ["nothing"];
    expect(parsePluginManifest(required).ok).toBe(false);
    const nested = clone(); nested.contributes.mcpTools[1].inputSchema.properties.query = { type: "object" };
    expect(parsePluginManifest(nested).ok).toBe(false);
    const duplicate = clone(); duplicate.contributes.mcpTools.push(duplicate.contributes.mcpTools[0]);
    expect(parsePluginManifest(duplicate).ok).toBe(false);
  });

  it("overlays stored settings on the defaults, dropping values that no longer fit", () => {
    const settings: PluginSetting[] = [
      { key: "hosts", title: "主机", type: "hostList", default: [] },
      { key: "cap", title: "上限", type: "number", default: 20, minimum: 1 },
      { key: "remote", title: "仓库", type: "string", default: "" },
    ];
    expect(resolvePluginSettings(settings, { hosts: ["a"], cap: 0, remote: 3, stray: true })).toEqual({ hosts: ["a"], cap: 20, remote: "" });
    expect(validPluginSettingValue(settings[0]!, ["a", ""])).toBe(false);
  });
});
