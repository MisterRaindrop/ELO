import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  cacheDir: ".vite-cache/gui",
  test: {
    maxWorkers: 1,
    fileParallelism: false,
    include: ["tests/nightly/L3-gui/**/*.gui.test.ts"],
    retry: 0,
    testTimeout: 90_000,
    hookTimeout: 60_000,
  },
  plugins: [react()],
  resolve: {
    alias: {
      "@renderer": resolve("src/renderer/src"),
      "@shared": resolve("src/shared"),
    },
  },
});
