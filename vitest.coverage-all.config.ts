import { defineConfig } from "vitest/config";
import baseConfig from "./vitest.config.ts";

export default defineConfig({
  ...baseConfig,
  test: {
    ...baseConfig.test,
    include: [
      "src/**/*.test.{ts,tsx}",
      "plugins/**/*.test.{ts,tsx}",
      "scripts/**/*.test.{js,mjs,ts}",
      "tests/nightly/L1-specs/**/*.test.ts",
      "tests/nightly/upgrade/**/*.test.ts",
    ],
    exclude: baseConfig.test?.exclude?.filter((pattern) => pattern !== "tests/nightly/**"),
    // Keep retries off so coverage runs never mask timing-sensitive test flakes.
    maxWorkers: 3,
    retry: 0,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    coverage: {
      ...baseConfig.test?.coverage,
      reportsDirectory: "coverage/combined",
    },
  },
});
