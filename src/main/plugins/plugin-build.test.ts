import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildBundledPlugins } from "../../../vite.plugins.config";
import { discoverBundledPlugins } from "./plugin-discovery";
import { buildPluginWorkerEnv, startPluginWorker } from "./plugin-worker-process";

const runtime = resolve(__dirname, "../../shared/plugins/worker-runtime.ts");
let root: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "moshi-plugin-build-"));
  const plugin = join(root, "plugins/fixture");
  mkdirSync(join(plugin, "src/wiki"), { recursive: true });
  writeFileSync(join(plugin, "moshi-plugin.json"), JSON.stringify({
    manifestVersion: 1, id: "fixture", publisher: "moshi", name: "样例", version: "0.1.0", engines: { moshi: ">=0.9.0" },
    execution: "trusted-worker", pluginApi: 1, main: "dist/worker.mjs",
    contributes: { panels: [{ id: "wiki", title: "样例", entry: "dist/wiki/index.html", ui: "html", placement: "global-sidebar" }], commands: [{ id: "go", title: "开始" }] },
    capabilities: [{ kind: "hosts:read" }, { kind: "storage:own" }],
  }));
  writeFileSync(join(plugin, "src/worker.ts"), `
import { runPluginWorker } from ${JSON.stringify(runtime)};
runPluginWorker((host) => ({
  invokeCommand: async (commandId) => ({ commandId, dataDir: await host.storage.dataDir() }),
  callMcpTool: async (tool) => ({ text: tool }),
  handlePanelRequest: async (name) => ({ name, hosts: await host.hosts.list() }),
}));
`);
  writeFileSync(join(plugin, "src/wiki/index.html"), `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="./main.ts"></script></body></html>`);
  writeFileSync(join(plugin, "src/wiki/main.ts"), `document.getElementById("root")!.textContent = "知识库";`);
  await buildBundledPlugins(root);
}, 60_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("bundled plugin build", () => {
  it("builds the worker and the panel outside app.asar, and the built worker runs", async () => {
    const out = join(root, "out/plugins/fixture");
    expect(existsSync(join(out, "moshi-plugin.json"))).toBe(true);
    const html = readFileSync(join(out, "dist/wiki/index.html"), "utf8");
    expect(html).toMatch(/src="\.\/assets\/[^"]+\.js"/u);
    const [discovered] = await discoverBundledPlugins(join(root, "out/plugins"));
    expect(discovered).toMatchObject({ key: "moshi.fixture" });
    expect(discovered!.error).toBeUndefined();
    const handle = await startPluginWorker({
      pluginId: "moshi.fixture", entryPath: discovered!.entryPath!, cwd: root, dataDir: join(root, "data"),
      executeHostCall: async (method) => method === "hosts.list" ? { ok: true, value: [{ hostId: "h", name: "host-a", kind: "ssh", connected: true }] } : { ok: false, code: "unknown_method", error: method },
      log: () => undefined,
      forkOptions: { execPath: process.execPath, env: buildPluginWorkerEnv() },
    });
    try {
      expect(await handle.request("command.invoke", { commandId: "go" }, 5_000, "go")).toEqual({ commandId: "go", dataDir: join(root, "data") });
      expect(await handle.request("panel.request", { name: "list", input: {} }, 5_000, "list")).toEqual({ name: "list", hosts: [{ hostId: "h", name: "host-a", kind: "ssh", connected: true }] });
    } finally {
      await handle.dispose();
    }
  });

  it("marks a plugin without its build as not runnable", async () => {
    rmSync(join(root, "out/plugins/fixture/dist/worker.mjs"));
    const [discovered] = await discoverBundledPlugins(join(root, "out/plugins"));
    expect(discovered!.error).toContain("找不到后台程序");
  });
});
