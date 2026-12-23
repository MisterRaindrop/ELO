import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { build, type Plugin } from "vite";
import { isIgnoredSkillPath, resolveBundledSkillDirectory } from "./src/main/agent-hub/skill-catalog";

/**
 * Builds every bundled plugin (plugins/<name>/moshi-plugin.json) into out/plugins/<name>/, which
 * is unpacked from app.asar like out/daemon: the worker is forked as a file and the panel is served
 * from its folder. Conventions: `main: dist/<x>.mjs` is built from `src/<x>.ts` (one self-contained
 * ES module for Node, node: built-ins left as imports); a panel `entry: dist/<dir>/index.html` is
 * built from `src/<dir>/index.html` with relative asset URLs. A plugin whose sources are not there
 * yet is copied without them, and Moshi shows it as not built.
 */
export function bundledPluginsBuild(root = process.cwd()): Plugin {
  return {
    name: "moshi-bundled-plugins",
    apply: "build",
    async closeBundle() {
      await buildBundledPlugins(root);
    },
  };
}

export async function buildBundledPlugins(given: string): Promise<void> {
  // Vite names its outputs relative to real paths; a root reached through a link would confuse it.
  const root = realpathSync.native(resolve(given));
  const pluginsRoot = resolve(root, "plugins");
  const outRoot = resolve(root, "out/plugins");
  rmSync(outRoot, { recursive: true, force: true });
  if (!existsSync(pluginsRoot)) return;
  for (const name of readdirSync(pluginsRoot)) {
    const source = join(pluginsRoot, name);
    const manifestPath = join(source, "moshi-plugin.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      main?: string;
      contributes?: { panels?: Array<{ entry?: string }>; skills?: Array<{ path: string }> };
    };
    const out = join(outRoot, name);
    mkdirSync(out, { recursive: true });
    copyFileSync(manifestPath, join(out, "moshi-plugin.json"));
    const main = manifest.main ?? "";
    const workerSource = join(source, "src", `${basename(main).replace(/\.m?js$/u, "")}.ts`);
    if (/^dist\/[^/]+\.m?js$/u.test(main) && existsSync(workerSource)) {
      await build({
        configFile: false,
        logLevel: "warn",
        build: {
          ssr: workerSource,
          outDir: join(out, dirname(main)),
          emptyOutDir: false,
          target: "node22",
          minify: false,
          sourcemap: false,
          rollupOptions: { output: { format: "es", entryFileNames: basename(main), inlineDynamicImports: true } },
        },
        ssr: { noExternal: true, target: "node" },
      });
    } else {
      console.warn(`[plugins] ${name}: no worker source at ${workerSource}; built without its worker`);
    }
    for (const panel of manifest.contributes?.panels ?? []) {
      const match = /^dist\/([^/]+)\/index\.html$/u.exec(panel.entry ?? "");
      const panelRoot = match ? join(source, "src", match[1]!) : "";
      if (!match || !existsSync(join(panelRoot, "index.html"))) {
        console.warn(`[plugins] ${name}: no panel source for ${panel.entry ?? "?"}; built without it`);
        continue;
      }
      await build({
        configFile: false,
        logLevel: "warn",
        root: panelRoot,
        base: "./",
        plugins: [react()],
        build: { outDir: join(out, "dist", match[1]!), emptyOutDir: true, target: "chrome130", sourcemap: false, modulePreload: { polyfill: false } },
      });
    }
    for (const skill of manifest.contributes?.skills ?? []) {
      try {
        const directory = await resolveBundledSkillDirectory(source, skill.path);
        copySkillDirectory(directory, join(out, skill.path));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`[plugins] ${name}: cannot bundle skill ${skill.path} (${detail})`, { cause: error });
      }
    }
  }
}

function copySkillDirectory(source: string, destination: string): void {
  mkdirSync(destination, { recursive: true });
  for (const name of readdirSync(source)) {
    if (isIgnoredSkillPath(name)) continue;
    const input = join(source, name);
    const output = join(destination, name);
    const info = lstatSync(input);
    if (info.isDirectory()) copySkillDirectory(input, output);
    else if (info.isFile()) copyFileSync(input, output);
    else throw new Error(`Expected a regular skill file or directory at ${input}`);
  }
}
