import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  cacheDir: ".vite-cache/nightly",
  test: {
    maxWorkers: 4,
    include: ["tests/nightly/**/*.test.ts", "tests/nightly/**/*.test.tsx"],
    exclude: ["tests/nightly/L3-gui/**"],
    retry: 0,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    coverage: {
      enabled: false,
      provider: "v8",
      reporter: ["text-summary", "json-summary", "html"],
      include: ["src/**/*.{ts,tsx}"],
      exclude: [
        "**/*.test.*", "**/*.spec.*", "**/*.d.ts", "**/testing/**",
        "**/*fixture*", "**/*test-support*", "**/__snapshots__/**",
      ],
      reportsDirectory: "coverage/nightly",
    },
  },
  plugins: [react()],
  resolve: {
    alias: {
      "@renderer": resolve("src/renderer/src"),
      "@shared": resolve("src/shared"),
    },
  },
});
