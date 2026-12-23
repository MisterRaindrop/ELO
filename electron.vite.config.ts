import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { build as viteBuild, type Plugin } from "vite";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import { bundledPluginsBuild } from "./vite.plugins.config";

/** Build the terminal daemon's own bundle (vite.daemon.config.ts) whenever the main process builds. */
function daemonEntryBuild(): Plugin {
  return {
    name: "moshi-daemon-entry",
    apply: "build",
    async closeBundle() {
      await viteBuild({ configFile: resolve("vite.daemon.config.ts") });
    },
  };
}

const REACT_VENDOR_PACKAGES = new Set(["react", "react-dom", "scheduler"]);

const XTERM_CORE_VENDOR_PACKAGES = new Set([
  "@xterm/xterm",
  "@xterm/addon-webgl",
  "@xterm/addon-fit",
  "@xterm/addon-search",
]);

const MARKDOWN_VENDOR_PACKAGES = new Set([
  "react-markdown",
  "remark-gfm",
  "remark-parse",
  "remark-rehype",
  "unified",
  "vfile",
  "vfile-message",
  "property-information",
  "markdown-table",
  "inline-style-parser",
  "style-to-js",
  "style-to-object",
  "trough",
  "extend",
  "trim-lines",
  "decode-named-character-reference",
  "comma-separated-tokens",
  "space-separated-tokens",
  "longest-streak",
  "estree-util-is-identifier-name",
  "html-url-attributes",
  "ccount",
  "escape-string-regexp",
  "is-plain-obj",
  "bail",
  "devlop",
  "@ungap/structured-clone",
]);

function extractNodeModulePackage(id: string): string | null {
  const normalized = id.replaceAll("\\", "/");
  const idx = normalized.lastIndexOf("/node_modules/");
  if (idx === -1) return null;
  const rest = normalized.slice(idx + "/node_modules/".length);
  const parts = rest.split("/");
  if (parts.length === 0) return null;
  return parts[0].startsWith("@") && parts.length > 1 ? `${parts[0]}/${parts[1]}` : parts[0];
}

function rendererManualChunks(id: string): string | undefined {
  // Keep language grammars, language services and workers on Monaco's own lazy edges.
  if (/\/node_modules\/monaco-editor\/esm\/vs\/(?:base|editor|platform)\//u.test(id) && !id.includes("?worker")) {
    return "monaco-core";
  }
  const pkg = extractNodeModulePackage(id);
  if (!pkg) return undefined;

  if (REACT_VENDOR_PACKAGES.has(pkg)) return "react-runtime";
  if (XTERM_CORE_VENDOR_PACKAGES.has(pkg)) return "vendor-xterm";
  if (pkg === "livekit-client") return "livekit";
  if (pkg === "cytoscape") return "cytoscape";
  if (pkg === "katex") return "katex";
  if (pkg === "zod") return "vendor-zod";
  if (
    MARKDOWN_VENDOR_PACKAGES.has(pkg) ||
    pkg.startsWith("micromark") ||
    pkg.startsWith("mdast-util-") ||
    pkg.startsWith("hast-util-") ||
    pkg.startsWith("unist-util-") ||
    pkg.startsWith("remark-") ||
    pkg.startsWith("rehype-")
  ) {
    return "markdown";
  }

  return undefined;
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin(), daemonEntryBuild(), bundledPluginsBuild()],
    build: {
      rollupOptions: {
        input: {
          index: resolve("src/main/index.ts"),
          "moshi-cli": resolve("src/cli/moshi-cli.ts"),
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        // The guest preload of plugin panels is its own sandboxed file; it imports nothing shared.
        input: {
          index: resolve("src/preload/index.ts"),
          "plugin-frame-guest": resolve("src/preload/plugin-frame-guest.ts"),
        },
        output: {
          format: "cjs",
          entryFileNames: "[name].cjs",
        },
      },
    },
  },
  renderer: {
    cacheDir: resolve(".vite-cache/renderer"),
    resolve: {
      alias: {
        "@renderer": resolve("src/renderer/src"),
        "@shared": resolve("src/shared"),
        // The persistent discussion host mounts a sidebar only once a discussion is opened.
        "../voice/VoiceSidebar": resolve("src/renderer/src/components/LazyVoiceSidebar.tsx"),
      },
    },
    build: {
      minify: "esbuild",
      rollupOptions: {
        output: {
          onlyExplicitManualChunks: true,
          manualChunks: rendererManualChunks,
        },
      },
    },
    plugins: [react()],
  },
});
