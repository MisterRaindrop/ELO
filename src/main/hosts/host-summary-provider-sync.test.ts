import { spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeActivityAiSummarySettings } from "../../shared/activity";
import { defaultPluginModelSettings, type PluginModelSettings } from "../../shared/plugins/plugin-model-settings";
import { HostSummaryProviderSync, removeSummaryProviderScript, writeSummaryProviderScript } from "./host-summary-provider-sync";
import { hostSyncFixture, testHome } from "./host-sync-test-support";

afterEach(() => vi.useRealTimers());

function fixture() {
  vi.useFakeTimers();
  const host = hostSyncFixture();
  const settings = normalizeActivityAiSummarySettings({ enabled: true });
  const plugin: PluginModelSettings = { ...defaultPluginModelSettings, models: { deepseek: "deepseek-chat", openai: "gpt-example", custom: "custom-model" } };
  const apiKey = vi.fn(async (secretId: string): Promise<string | null> => "only-on-stdin-" + secretId);
  const sync = new HostSummaryProviderSync(host.transport, { settings: () => settings, pluginModelSettings: () => plugin, apiKey });
  const flush = async () => { sync.schedule(); await vi.advanceTimersByTimeAsync(500); };
  return { ...host, sync, settings, plugin, apiKey, flush };
}

describe("HostSummaryProviderSync", () => {
  it("never reads or sends a key by default, debounces opt-in and hashes content without updatedAt", async () => {
    const { sync, flush, bindings, apiKey, run, connect, snapshot, settings, plugin } = fixture();
    await flush();
    expect(sync.status(bindings[0])).toBe("off");
    expect(connect).not.toHaveBeenCalled();
    expect(apiKey).not.toHaveBeenCalled();
    bindings[0].summarySyncEnabled = true;
    sync.schedule("a");
    await vi.advanceTimersByTimeAsync(400);
    sync.schedule("a");
    await vi.advanceTimersByTimeAsync(400);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(connect.mock.calls.map(([host]) => host.id)).toEqual(["a"]);
    expect(sync.status(bindings[0])).toBe("synced");
    const [argv, input] = run.mock.calls[0];
    expect(argv).toEqual(["sh", "-c", writeSummaryProviderScript, "summary-provider", String(Buffer.byteLength(input!))]);
    expect(JSON.parse(input!)).toEqual({
      v: 1, enabled: true, provider: "deepseek", endpoint: "https://api.deepseek.com/chat/completions", model: "deepseek-chat",
      apiKey: "only-on-stdin-deepseek", tokenField: "max_tokens", reasoningEffort: null, language: "zh",
      updatedAt: expect.stringMatching(/^\d{4}-.*Z$/u),
    });
    await flush();
    expect(run).toHaveBeenCalledOnce();
    snapshot.language = "en";
    plugin.provider = "openai";
    plugin.reasoningEffort = "high";
    await flush();
    expect(JSON.parse(run.mock.calls[1][1]!)).toMatchObject({
      endpoint: "https://api.openai.com/v1/chat/completions", provider: "openai", model: "gpt-example",
      apiKey: "only-on-stdin-openai", tokenField: "max_completion_tokens", reasoningEffort: "high", language: "en",
    });
    settings.provider = "custom";
    settings.models.custom = "override";
    plugin.customBaseUrl = "https://model.test/v1/";
    await flush();
    expect(JSON.parse(run.mock.calls[2][1]!)).toMatchObject({
      provider: "custom", model: "override", endpoint: "https://model.test/v1/chat/completions", apiKey: "only-on-stdin-openai-compatible",
    });
    apiKey.mockResolvedValue("rotated");
    await flush();
    expect(JSON.parse(run.mock.calls[3][1]!).apiKey).toBe("rotated");
    expect(JSON.stringify(run.mock.calls.map(([args]) => args))).not.toMatch(/only-on-stdin|rotated|model\.test/u);
  });

  it.each(["off", "disabled", "missing key", "unconfigured"])("removes the file on %s and retries on reconnect", async (why) => {
    const { sync, bindings, settings, apiKey, run, snapshot, flush } = fixture();
    bindings[0].summarySyncEnabled = true;
    await flush();
    if (why === "off") bindings[0].summarySyncEnabled = false;
    if (why === "disabled") settings.enabled = false;
    if (why === "missing key") apiKey.mockResolvedValue(null);
    if (why === "unconfigured") settings.provider = "custom";
    snapshot.hosts[0].runtimeState = "disconnected";
    await flush();
    expect(sync.status(bindings[0])).toBe("waiting");
    expect(run).toHaveBeenCalledOnce();
    snapshot.hosts[0].runtimeState = "online";
    run.mockRejectedValueOnce(new Error("offline"));
    await flush();
    expect(sync.status(bindings[0])).toBe("failed");
    await flush();
    expect(sync.status(bindings[0])).toBe(why === "off" ? "removed" : "unconfigured");
    expect(run.mock.calls[2][0][2]).toBe(removeSummaryProviderScript);
    expect(run.mock.calls[2][1]).toBe("");
    await flush();
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("isolates keychain failures, cancelled opt-ins, edited targets and pending disconnects", async () => {
    const { bindings, apiKey, snapshot, flush, run, sync, registry } = fixture();
    bindings[0].summarySyncEnabled = true;
    bindings[1].summarySyncEnabled = true;
    apiKey.mockRejectedValueOnce(new Error("locked"));
    await flush();
    expect(run).toHaveBeenCalledOnce();
    expect(sync.status(bindings[0])).toBe("failed");
    let release!: (value: string) => void;
    apiKey.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await flush();
    bindings[0].summarySyncEnabled = false;
    sync.schedule("a");
    release("stale-value");
    await vi.advanceTimersByTimeAsync(500);
    expect(JSON.stringify(run.mock.calls)).not.toContain("stale-value");
    expect(run.mock.calls.at(-1)?.[0][2]).toBe(removeSummaryProviderScript);
    bindings[0].summarySyncEnabled = true;
    snapshot.hosts[0].host.username = "other";
    registry.bumpRevision("b");
    await flush();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it.skipIf(process.platform === "win32")("uses private permissions, leaves good data intact on EOF and refuses symlinks", async () => {
    const home = await testHome();
    const dir = join(home, ".config/elo-uplink");
    const file = join(dir, "summary-provider.json");
    await mkdir(dir, { recursive: true, mode: 0o755 });
    const json = JSON.stringify({ apiKey: "dummy", model: "中文 $(exit 1)" });
    const run = (script: string, input = "") => spawnSync("sh", ["-c", script, "config", String(Buffer.byteLength(json))],
      { input, env: { ...process.env, HOME: home } }).status;
    expect(run(writeSummaryProviderScript, json)).toBe(0);
    expect(run(writeSummaryProviderScript, "truncated")).not.toBe(0);
    expect(await readFile(file, "utf8")).toBe(json);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect(await readdir(dir)).toEqual(["summary-provider.json"]);
    expect(run(removeSummaryProviderScript)).toBe(0);
    expect(run(removeSummaryProviderScript)).toBe(0);
    expect(await readdir(dir)).toEqual([]);
    const linked = await testHome();
    await symlink(join(home, ".config"), join(linked, ".config"));
    expect(spawnSync("sh", ["-c", writeSummaryProviderScript, "config", String(Buffer.byteLength(json))],
      { input: json, env: { ...process.env, HOME: linked } }).status).not.toBe(0);
  });
});
