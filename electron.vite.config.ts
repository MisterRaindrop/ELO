import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { build as viteBuild, type Plugin } from "vite";
import { defineConfig } from "electron-vite";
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

/** Ship the standalone Node chat host alongside the terminal daemon. */
function chatHostEntryBuild(): Plugin {
  return {
    name: "elo-chat-host-entry",
    apply: "build",
    async closeBundle() {
      await viteBuild({ configFile: resolve("vite.chat-host.config.ts") });
    },
  };
}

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

function isMarkdownModule(id: string): boolean {
  const normalized = id.replaceAll("\\", "/");
  const idx = normalized.lastIndexOf("/node_modules/");
  if (idx === -1) return false;
  const rest = normalized.slice(idx + "/node_modules/".length);
  const pkg = rest.split("/", rest.startsWith("@") ? 2 : 1).join("/");
  return MARKDOWN_VENDOR_PACKAGES.has(pkg) || /^(?:micromark|(?:mdast|hast|unist)-util-|remark-|rehype-)/u.test(pkg);
}

export default defineConfig({
  main: {
    plugins: [daemonEntryBuild(), chatHostEntryBuild(), bundledPluginsBuild()],
    build: {
      rolldownOptions: {
        input: {
          index: resolve("src/main/index.ts"),
          "moshi-cli": resolve("src/cli/moshi-cli.ts"),
        },
      },
    },
  },
  preload: {
    build: {
      rolldownOptions: {
        // The guest preload of plugin panels is its own sandboxed file; it imports nothing shared.
        input: {
          index: resolve("src/preload/index.ts"),
          "markdown-popout": resolve("src/preload/markdown-popout.ts"),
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
      // electron-vite disables minification by default. Use Vite's default minifier.
      minify: true,
      rolldownOptions: {
        output: {
          strictExecutionOrder: true,
          codeSplitting: {
            includeDependenciesRecursively: false,
            groups: [
              // Keep language grammars, language services and workers on Monaco's own lazy edges.
              {
                name: "monaco-core",
                test: (id) => !id.includes("?worker") &&
                  /\/node_modules\/monaco-editor\/esm\/vs\/(?:base|editor|platform)\//u.test(id.replaceAll("\\", "/")),
              },
              { name: "react-runtime", test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/ },
              { name: "vendor-xterm", test: /[\\/]node_modules[\\/]@xterm[\\/](?:xterm|addon-webgl|addon-fit|addon-search)[\\/]/ },
              { name: "livekit", test: /[\\/]node_modules[\\/]livekit-client[\\/]/ },
              { name: "cytoscape", test: /[\\/]node_modules[\\/]cytoscape[\\/]/ },
              { name: "katex", test: /[\\/]node_modules[\\/]katex[\\/]/ },
              { name: "vendor-zod", test: /[\\/]node_modules[\\/]zod[\\/]/ },
              { name: "codemirror-markdown", test: /[\\/]node_modules[\\/](?:@codemirror|@lezer|lowlight|highlight\.js)[\\/]/ },
              { name: "markdown", test: isMarkdownModule },
            ],
          },
        },
      },
    },
    plugins: [react()],
  },
});
