import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

// Real machines. See tests/lab/README.md.
const withMac = process.env.ELO_LAB_HOSTS?.split(",").includes("mac");

export default defineConfig({
  cacheDir: ".vite-cache/lab",
  test: {
    include: ["tests/lab/**/*.lab.test.ts"],
    exclude: withMac ? [] : ["tests/lab/mac-app.lab.test.ts"],
    maxWorkers: 3,
    retry: 0,
    testTimeout: 180_000,
    hookTimeout: 300_000,
  },
  resolve: { alias: { "@shared": resolve("src/shared") } },
});
