import { isBuiltin } from "node:module";
import { resolve } from "node:path";
import { defineConfig } from "vite";

// elo-core copies just this ES module to the remote machine.
export default defineConfig({
  logLevel: "warn",
  build: {
    ssr: resolve(import.meta.dirname, "src/chat-host/chat-host-entry.ts"),
    outDir: resolve(import.meta.dirname, "out/chat-host"),
    emptyOutDir: true,
    target: "node22",
    minify: false,
    sourcemap: false,
    rolldownOptions: {
      external: (id) => id.startsWith("node:") || isBuiltin(id),
      output: { format: "es", entryFileNames: "elo-chat-host.mjs", codeSplitting: false },
    },
  },
  ssr: { noExternal: true, target: "node" },
});
