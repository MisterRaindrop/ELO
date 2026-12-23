import { existsSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { expect, it } from "vitest";
import { startPluginWorker } from "../../../src/main/plugins/plugin-worker-process";
import { WORKER_METHODS } from "../../../src/shared/plugins/plugin-protocol";
import { defaultKnowledgeSettings } from "./host-api";

it("forks the bundled Knowledge Worker, answers raw-only MCP and checkpoints before idle exit", async () => {
  const root = await mkdtemp(join(tmpdir(), "kb-worker-"));
  try {
    await build({
      configFile: false,
      logLevel: "warn",
      build: {
        ssr: fileURLToPath(new URL("./knowledge-worker.ts", import.meta.url)),
        outDir: join(root, "dist"),
        emptyOutDir: true,
        target: "node22",
        rollupOptions: { output: { entryFileNames: "knowledge-worker.mjs", inlineDynamicImports: true } },
      },
      ssr: { noExternal: true, target: "node" },
    });
    const logs: string[] = [];
    const started = performance.now();
    const worker = await startPluginWorker({
      pluginId: "moshi.knowledge",
      cwd: root,
      dataDir: root,
      entryPath: join(root, "dist", "knowledge-worker.mjs"),
      log: (_level, message) => logs.push(message),
      executeHostCall: async (method) => {
        if (method === "secrets.get") return { ok: true, value: "test-raw-key" };
        if (method === "settings.get") return { ok: true, value: defaultKnowledgeSettings };
        if (method === "badge.set") return { ok: true, value: undefined };
        return { ok: false, code: "unknown_method", error: method };
      },
    });
    const ready = performance.now();
    const mcp = (tool: string, args: Record<string, unknown>) =>
      worker.request(WORKER_METHODS.mcpCall, { tool, args, caller: { label: "test", scope: "local-full" } }, 5_000, tool);
    try {
      const startup = logs.find((line) => line.startsWith("worker startup"));
      expect(startup).toMatch(/fork=[\d.]+ms ready=[\d.]+ms init=[\d.]+ms/u);
      expect(await mcp("kb_search", { query: "test", kind: "raw" })).toMatchObject({ text: expect.stringContaining("Raw layer (0)") });
      const firstMcp = performance.now();
      expect(existsSync(join(root, "knowledge", ".git"))).toBe(false);

      // Keep a separate connection open to distinguish the explicit checkpoint from last-close cleanup.
      const file = join(root, "index.sqlite");
      const observer = new DatabaseSync(file, { readOnly: true });
      try {
        expect(await mcp("kb_save_document", { name: "test.md", content: "test" })).toMatchObject({ text: expect.stringContaining("saved in the raw layer") });
        expect(statSync(`${file}-wal`).size).toBeGreaterThan(0);
        expect(await worker.request(WORKER_METHODS.canIdleExit, {}, 5_000, "idle check")).toEqual({ ok: true });
        const exited = new Promise((resolve) => worker.onExit((code, signal) => resolve({ code, signal })));
        const draining = performance.now();
        await worker.dispose("idle");
        const drained = performance.now();
        expect(await exited).toEqual({ code: 0, signal: null });
        expect(statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0).toBe(0);
        expect(observer.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
        if (process.env.MOSHI_WP05_TIMINGS === "1") {
          console.info(`${startup} | start-to-ready=${(ready - started).toFixed(1)}ms ready-to-first-MCP=${(firstMcp - ready).toFixed(1)}ms idle-drain=${(drained - draining).toFixed(1)}ms`);
        }
      } finally {
        observer.close();
      }
    } finally {
      await worker.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
}, 20_000);
