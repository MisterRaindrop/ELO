import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { configDefaults, defineConfig } from "vitest/config";

// These suites run POSIX host fixtures directly or assert Unix filesystem behavior.
const windowsPosixOnlyTests = process.platform === "win32" ? [
  // macOS packaging and daemon bundle paths.
  "scripts/publish-mac-release.test.mjs",
  "src/main/daemon/electron-daemon.test.ts",

  // Executable shebang fixtures, POSIX shell commands and Unix process signals.
  "src/main/agent-catalog/AgentDetectionService.test.ts",
  "src/main/executions/AntigravityBrain.test.ts",
  "src/main/executions/BotBrain.test.ts",
  "src/main/executions/CliExtraBrains.test.ts",
  "src/main/executions/LocalCheckRunner.test.ts",
  "src/main/sessions/agent-launch.test.ts",
  "src/main/structured-chat/acp-chat.test.ts",
  "src/main/structured-chat/agent-process.test.ts",
  "src/main/voice/codex-rpc.test.ts",

  // tmux, PTYs, Unix socket files and their permissions.
  "src/main/hooks/hook-script.daemon.test.ts",
  "src/main/hooks/hook-script.test.ts",
  "src/main/remote-daemon/remote-daemon-endpoints.test.ts",
  "src/main/sessions/DaemonBackend.integration.test.ts",
  "src/main/sessions/daemon-presence.test.ts",

  // TLS fixtures generated with /usr/bin/openssl, plus iOS tooling in some cases.
  "src/main/mobile/mobile-commands.integration.test.ts",
  "src/main/mobile/mobile-discussions.integration.test.ts",
  "src/main/mobile/mobile-runtime.test.ts",
  "src/main/mobile/mobile-server.test.ts",
  "src/main/mobile/mobile-voice-library.test.ts",
  "src/main/mobile/trusted-tailnet-certificate.test.ts",

  // Python fixtures using POSIX permissions, home lookup, flock or symlinks.
  "src/main/moshi-home.test.ts",
  "src/main/hooks/HookInstaller.test.ts",
  "src/main/hooks/codex-hook-trust.test.ts",
  "src/main/mobile/mobile-session-chat.test.ts",
  "src/main/mobile/terminal-chat.test.ts",
  "src/main/session-search/session-search-script.test.ts",
  "src/main/structured-chat/history.test.ts",
  "src/main/voice/local-project-reader.test.ts",

  // Remote SSH, Git and file integration fixtures run POSIX scripts on the host.
  "src/main/providers/ccmux/keychain-ssh-runner.test.ts",
  "src/main/remote-daemon/remote-daemon-hosts.test.ts",
  "src/main/remote-daemon/remote-daemon-installer.test.ts",
  "src/main/sessions/session-worktree.test.ts",
  "src/main/surface-workbench/surface-workbench.test.ts",
  "src/main/surface-workbench/watch-git-search.test.ts",
  "src/main/workbench/GitReadService.test.ts",
  "src/main/workbench/RemoteFileOperations.integration.test.ts",
  "src/main/workbench/RemoteFileTransferService.mobile-bridge.test.ts",
  "src/main/workbench/git-actions/GitActionsService.test.ts",
  "src/main/workbench/git-actions/GitWriteService.test.ts",
  "src/main/workbench/git-actions/host-command.test.ts",
  "src/main/worktree-cleanup/worktree-cleanup-script.test.ts",
  "src/main/worktree-cleanup/worktree-cleanup-service.test.ts",
  "src/main/worktrees/worktree-overview.test.ts",
  "src/renderer/src/workbench/git-actions/gitlab-trace.integration.test.tsx",
] : [];

// These suites use Node's built-in node:test runner and are executed via `npm run test:e2e-scripts`.
const nodeTestRunnerSuites = [
  "scripts/autotest/run-index.test.mjs",
  "scripts/autotest/run-flywheel-cycle.test.mjs",
  "scripts/autotest/nightly/nightly.test.mjs",
  "scripts/e2e/mac-preflight.test.mjs",
  "scripts/e2e/build-qa-mac.test.mjs",
  "scripts/e2e/run-ssh-pty-recovery-smoke.test.mjs",
  "scripts/e2e/run-computer-use-sample.test.mjs",
];

const parsedMaxWorkers = Number(process.env.VITEST_MAX_WORKERS);
const defaultMaxWorkers = process.env.CI
  ? 4
  : Math.min(6, Math.max(4, Math.floor(availableParallelism() * 0.35)));
const maxWorkers = Number.isInteger(parsedMaxWorkers) && parsedMaxWorkers > 0
  ? parsedMaxWorkers
  : defaultMaxWorkers;

export default defineConfig({
  cacheDir: ".vite-cache",
  test: {
    maxWorkers,
    env: {
      LC_ALL: "en_US.UTF-8",
      LANG: "en_US.UTF-8",
    },
    retry: process.env.CI ? 1 : 0,
    testTimeout: process.platform === "win32" ? 25_000 : 20_000,
    exclude: [...configDefaults.exclude, ...windowsPosixOnlyTests, ...nodeTestRunnerSuites, "tests/nightly/**", "tests/lab/**"],
    coverage: {
      enabled: false,
      provider: "v8",
      reporter: ["text-summary", "json-summary", "html"],
      include: ["src/**/*.{ts,tsx}"],
      exclude: [
        "**/*.test.*", "**/*.spec.*", "**/*.d.ts", "**/testing/**",
        "**/*fixture*", "**/*test-support*", "**/__snapshots__/**",
      ],
      reportsDirectory: "coverage",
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
