import { resolve } from "node:path";
import { build, defineConfig, type Plugin } from "vite";

/**
 * moshi-pane.js, the hook's tool for daemon terminals, built on its own into the same directory
 * (one self-contained file, nothing shared with daemon-entry.js), after the daemon's bundle.
 */
function moshiPaneBuild(): Plugin {
  let outDir = "";
  return {
    name: "moshi-pane-tool",
    apply: "build",
    configResolved(config) {
      outDir = config.build.outDir;
    },
    async closeBundle() {
      await build({
        configFile: false,
        logLevel: "warn",
        build: {
          ssr: resolve(import.meta.dirname, "src/daemon/moshi-pane-entry.ts"),
          outDir,
          emptyOutDir: false,
          target: "node22",
          minify: false,
          sourcemap: false,
          rolldownOptions: { output: { format: "es", entryFileNames: "moshi-pane.js", codeSplitting: false } },
        },
        ssr: { noExternal: true, target: "node" },
      });
    },
  };
}

// The terminal daemon is built on its own into out/daemon/daemon-entry.js: one self-contained
// ES module (xterm and the rest bundled in) that runs under plain Node. Only node-pty stays
// outside, a native module loaded from node_modules beside it (app.asar.unpacked when packaged,
// or the Linux build uploaded with it to a remote host). Built by electron.vite.config.ts after
// the main process, and on its own with `vite build -c vite.daemon.config.ts`.
export default defineConfig({
  logLevel: "warn",
  resolve: {
    alias: {
      // The CommonJS builds, as Node loads them in tests (src/daemon/emulation/xterm.ts takes
      // their default export). The headless package's "module" field names a missing file.
      "@xterm/headless-daemon": resolve(import.meta.dirname, "node_modules/@xterm/headless-daemon/lib-headless/xterm-headless.js"),
      "@xterm/addon-serialize-daemon": resolve(import.meta.dirname, "node_modules/@xterm/addon-serialize-daemon/lib/addon-serialize.js"),
    },
  },
  build: {
    ssr: resolve(import.meta.dirname, "src/daemon/daemon-entry.ts"),
    outDir: resolve(import.meta.dirname, "out/daemon"),
    emptyOutDir: true,
    target: "node22",
    minify: false,
    sourcemap: false,
    rolldownOptions: {
      external: ["node-pty"],
      output: { format: "es", entryFileNames: "daemon-entry.js", codeSplitting: false },
    },
  },
  ssr: { noExternal: true, external: ["node-pty"], target: "node" },
  plugins: [
    moshiPaneBuild(),
    {
      name: "moshi-daemon-package-type",
      // Mark the directory as ES modules wherever it is copied: app.asar.unpacked has no
      // package.json of Moshi's above it, and neither has a remote host's runtime directory.
      generateBundle() {
        this.emitFile({ type: "asset", fileName: "package.json", source: '{ "type": "module" }\n' });
      },
    },
  ],
});
