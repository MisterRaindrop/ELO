import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import {
  AgentBackendRegistry,
  type AgentBackend,
  type AgentRunInput,
} from "../agents/agent-backend";
import { RemoteCommandError, type RemoteCommandRunner } from "../remote";
import {
  AutopilotVerificationRunner,
  boundVerificationOutput,
  runCommandCheck,
  runCrossModelReview,
  runVerificationSuite,
  selectCrossReviewer,
} from "./VerificationRunner";

const sampleHost: HostRecord = {
  id: "host-1",
  displayName: "GPU Box",
  address: "10.0.0.42",
  sshPort: 22,
  username: "dev",
  authKind: "ssh-agent",
  preferredTransport: "ssh",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function makeBackend(overrides: Partial<AgentBackend> & { id: string }): AgentBackend {
  return {
    id: overrides.id,
    label: overrides.label ?? overrides.id,
    capabilities: overrides.capabilities ?? {
      enforcesReadOnly: true,
      resume: true,
      approvals: true,
      questions: true,
      locations: ["local", "ssh"],
    },
    availability: overrides.availability ?? (async () => ({ ok: true as const })),
    run:
      overrides.run ??
      (async () => ({
        sessionId: `${overrides.id}-session`,
        text: '{"verdict":"approve","findings":"All looks good."}',
      })),
  };
}

describe("VerificationRunner", () => {
  describe("boundVerificationOutput", () => {
    it("returns short output trimmed without modification", () => {
      expect(boundVerificationOutput("  ok\n")).toBe("ok");
    });

    it("truncates oversized output keeping the tail", () => {
      const text = "a".repeat(200) + "TAIL_MARKER";
      const bounded = boundVerificationOutput(text, 80);
      expect(bounded.length).toBeLessThanOrEqual(80);
      expect(bounded).toContain("[truncated");
      expect(bounded.endsWith("TAIL_MARKER")).toBe(true);
    });
  });

  describe.skipIf(process.platform === "win32")("runCommandCheck (local)", () => {
    it("runs a passing local command and tracks durationMs", async () => {
      const result = await runCommandCheck({ kind: "local" }, process.cwd(), "echo hello-verify", 10_000);
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain("hello-verify");
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });

    it("enforces pipefail on local commands", async () => {
      const result = await runCommandCheck({ kind: "local" }, process.cwd(), "false | true", 10_000);
      expect(result.exitCode).not.toBe(0);
    });

    it("handles blank command and aborted signal cleanly", async () => {
      const blank = await runCommandCheck({ kind: "local" }, process.cwd(), "   ", 5_000);
      expect(blank.exitCode).toBe(0);
      expect(blank.durationMs).toBe(0);

      const controller = new AbortController();
      controller.abort();
      const aborted = await runCommandCheck(
        { kind: "local" },
        process.cwd(),
        "echo never",
        5_000,
        undefined,
        controller.signal,
      );
      expect(aborted.exitCode).toBe(130);
    });

    it("kills the detached local process group and waits for exit on abort", async () => {
      const dir = mkdtempSync(join(tmpdir(), "moshi-verify-abort-"));
      const pidFile = join(dir, "pids.txt");
      const controller = new AbortController();
      try {
        const command = `sleep 30 & child=$!; printf '%s\\n%s\\n' "$$" "$child" > "${pidFile}"; wait`;
        const pending = runCommandCheck(
          { kind: "local" },
          dir,
          command,
          15_000,
          undefined,
          controller.signal,
        );

        let pids: number[] = [];
        await vi.waitFor(
          () => {
            const raw = readFileSync(pidFile, "utf8").trim();
            const parsed = raw
              .split(/\r?\n/u)
              .map((line) => Number(line.trim()))
              .filter((value) => Number.isInteger(value) && value > 0);
            expect(parsed.length).toBe(2);
            pids = parsed;
          },
          { timeout: 5_000 },
        );

        controller.abort();
        const result = await pending;
        expect(result.exitCode).toBe(130);

        for (const pid of pids) {
          let alive = true;
          try {
            process.kill(pid, 0);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") {
              alive = false;
            }
          }
          expect(alive).toBe(false);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 15_000);

    it("escalates to SIGKILL when a local verification process ignores SIGTERM on abort", async () => {
      const dir = mkdtempSync(join(tmpdir(), "moshi-verify-sigkill-"));
      const pidFile = join(dir, "pid.txt");
      const controller = new AbortController();
      try {
        const command = `trap '' TERM; printf '%s\\n' "$$" > "${pidFile}"; sleep 30`;
        const pending = runCommandCheck(
          { kind: "local" },
          dir,
          command,
          15_000,
          undefined,
          controller.signal,
        );

        let pid = 0;
        await vi.waitFor(
          () => {
            const parsed = Number(readFileSync(pidFile, "utf8").trim());
            expect(Number.isInteger(parsed) && parsed > 0).toBe(true);
            pid = parsed;
          },
          { timeout: 5_000 },
        );

        controller.abort();
        const result = await pending;
        expect(result.exitCode).toBe(130);

        let alive = true;
        try {
          process.kill(pid, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") {
            alive = false;
          }
        }
        expect(alive).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 15_000);

    it("kills a SIGTERM-trapping grandchild with redirected stdio before resolving on abort", async () => {
      const dir = mkdtempSync(join(tmpdir(), "moshi-verify-grandchild-"));
      const pidFile = join(dir, "grandchild.pid");
      const tmpPidFile = join(dir, "grandchild.pid.tmp");
      const controller = new AbortController();
      let grandchildPid = 0;
      try {
        // The grandchild installs SIGTERM ignore first, atomically records its PID, redirects
        // stdout/stderr to /dev/null so the parent's pipes close immediately when the shell dies
        // on SIGTERM, and execs sleep 30 (preserving SIG_IGN across exec).
        const command = `/bin/sh -c 'trap "" TERM; printf "%s\\n" "$$" > "$1"; mv "$1" "$2"; exec sleep 30' _ "${tmpPidFile}" "${pidFile}" >/dev/null 2>&1 & sleep 30`;
        const pending = runCommandCheck(
          { kind: "local" },
          dir,
          command,
          15_000,
          undefined,
          controller.signal,
        );

        await vi.waitFor(
          () => {
            const parsed = Number(readFileSync(pidFile, "utf8").trim());
            expect(Number.isInteger(parsed) && parsed > 0).toBe(true);
            grandchildPid = parsed;
          },
          { timeout: 5_000 },
        );

        expect(() => process.kill(grandchildPid, 0)).not.toThrow();

        controller.abort();
        const result = await pending;
        expect(result.exitCode).toBe(130);

        let probeError: NodeJS.ErrnoException | undefined;
        try {
          process.kill(grandchildPid, 0);
        } catch (error) {
          probeError = error as NodeJS.ErrnoException;
        }
        expect(probeError?.code).toBe("ESRCH");
      } finally {
        if (grandchildPid > 0) {
          try {
            process.kill(grandchildPid, "SIGKILL");
          } catch {
            // Already dead
          }
        }
        rmSync(dir, { recursive: true, force: true });
      }
    }, 15_000);
  });

  describe("runCommandCheck (ssh)", () => {
    it("passes cwd and command safely via bash -lc positional args and parses exit sentinel", async () => {
      const run = vi.fn<RemoteCommandRunner["run"]>(async (_host, argv) => {
        expect(argv[0]).toBe("bash");
        expect(argv[1]).toBe("-lc");
        expect(argv[2]).toContain("set -o pipefail");
        expect(argv[3]).toBe("moshi-verify");
        expect(argv[4]).toBe("/srv/my repo's dir");
        expect(argv[5]).toBe("npm test");
        return {
          stdout: "FAIL src/app.test.ts\n__MOSHI_VERIFY_EXIT__:1\n",
          stderr: "",
          exitCode: 0,
        };
      });

      const result = await runCommandCheck(
        { kind: "ssh", host: sampleHost },
        "/srv/my repo's dir",
        "npm test",
        15_000,
        { run },
      );

      expect(run).toHaveBeenCalledTimes(1);
      expect(result.exitCode).toBe(1);
      expect(result.output).toBe("FAIL src/app.test.ts");
    });

    it("falls back to ssh result.exitCode when sentinel is absent", async () => {
      const ssh: RemoteCommandRunner = {
        run: async () => ({ stdout: "out", stderr: "err", exitCode: 2 }),
      };
      const result = await runCommandCheck(
        { kind: "ssh", host: sampleHost },
        "/srv/app",
        "make test",
        10_000,
        ssh,
      );
      expect(result.exitCode).toBe(2);
      expect(result.output).toContain("out");
      expect(result.output).toContain("err");
    });

    it("captures RemoteCommandError exitCode without throwing", async () => {
      const ssh: RemoteCommandRunner = {
        run: async () => {
          throw new RemoteCommandError("SSH timed out", 124);
        },
      };
      const result = await runCommandCheck(
        { kind: "ssh", host: sampleHost },
        "/srv/app",
        "make test",
        1_000,
        ssh,
      );
      expect(result.exitCode).toBe(124);
      expect(result.output).toContain("timed out");
    });

    it("throws when ssh runner is missing for an ssh location", async () => {
      await expect(
        runCommandCheck({ kind: "ssh", host: sampleHost }, "/srv/app", "echo hi", 5_000),
      ).rejects.toThrow(/RemoteCommandRunner/);
    });

    it("forwards AbortSignal to ssh.run and returns exitCode 130 on abort", async () => {
      const controller = new AbortController();
      const run = vi.fn<RemoteCommandRunner["run"]>(async (_host, _argv, options) => {
        expect(options?.signal).toBe(controller.signal);
        controller.abort();
        throw new RemoteCommandError("aborted");
      });

      const result = await runCommandCheck(
        { kind: "ssh", host: sampleHost },
        "/srv/app",
        "npm test",
        10_000,
        { run },
        controller.signal,
      );

      expect(run).toHaveBeenCalledTimes(1);
      expect(result.exitCode).toBe(130);
    });
  });

  describe("runVerificationSuite", () => {
    it("stops on first failure by default", async () => {
      const commandsRun: string[] = [];
      const ssh: RemoteCommandRunner = {
        run: async (_host, argv) => {
          const cmd = argv[5];
          commandsRun.push(cmd);
          if (cmd === "step-2") {
            return { stdout: "boom\n__MOSHI_VERIFY_EXIT__:1\n", stderr: "", exitCode: 0 };
          }
          return { stdout: "ok\n__MOSHI_VERIFY_EXIT__:0\n", stderr: "", exitCode: 0 };
        },
      };

      const seen: number[] = [];
      const record = await runVerificationSuite(
        { kind: "ssh", host: sampleHost },
        "/srv/app",
        ["step-1", "step-2", "step-3"],
        {
          attempt: 2,
          ssh,
          onCheckFinished: (_check, index) => seen.push(index),
        },
      );

      expect(record.passed).toBe(false);
      expect(record.attempt).toBe(2);
      expect(commandsRun).toEqual(["step-1", "step-2"]);
      expect(seen).toEqual([0, 1]);
      expect(record.checks).toHaveLength(2);
    });

    it("runs all commands when stopOnFailure is false", async () => {
      const commandsRun: string[] = [];
      const ssh: RemoteCommandRunner = {
        run: async (_host, argv) => {
          const cmd = argv[5];
          commandsRun.push(cmd);
          const rc = cmd === "step-2" ? 1 : 0;
          return { stdout: `${cmd}\n__MOSHI_VERIFY_EXIT__:${rc}\n`, stderr: "", exitCode: 0 };
        },
      };

      const record = await runVerificationSuite(
        { kind: "ssh", host: sampleHost },
        "/srv/app",
        ["step-1", "step-2", "step-3"],
        { stopOnFailure: false, ssh },
      );

      expect(record.passed).toBe(false);
      expect(commandsRun).toEqual(["step-1", "step-2", "step-3"]);
      expect(record.checks.map((c) => c.exitCode)).toEqual([0, 1, 0]);
    });
  });

  describe("selectCrossReviewer & runCrossModelReview", () => {
    it("picks preferred alternate read-only backend and maps RunCrossReviewRecord", async () => {
      const capturedInputs: AgentRunInput[] = [];
      const codex = makeBackend({ id: "codex" });
      const claude = makeBackend({
        id: "claude",
        run: async (input) => {
          capturedInputs.push(input);
          return {
            sessionId: "claude-rev-1",
            text: 'Reviewed diff.\n{"verdict":"changes_requested","findings":"P1: Missing null guard in src/foo.ts:12"}',
          };
        },
      });
      const deepseek = makeBackend({ id: "deepseek" });
      const registry = new AgentBackendRegistry([codex, deepseek, claude]);

      const review = await runCrossModelReview(registry, {
        authorBackend: "codex",
        preferredReviewer: "claude",
        location: { kind: "local" },
        cwd: "/tmp/repo",
        goal: "Fix crash on empty input",
        summary: "Added guard",
        baseCommit: "abc1234",
        attempt: 1,
        signal: new AbortController().signal,
      });

      expect(review).toBeDefined();
      expect(review?.backend).toBe("claude");
      expect(review?.verdict).toBe("changes_requested");
      expect(review?.findings).toContain("Missing null guard");
      expect(review?.attempt).toBe(1);
      expect(capturedInputs[0]?.readOnly).toBe(true);
    });

    it.each(["en", "zh-CN"] as const)("passes a localized cross-review prompt to the reviewer in %s", async (language) => {
      const run = vi.fn(async (_input: AgentRunInput) => ({ sessionId: "review-session", text: "no verdict" }));
      const registry = new AgentBackendRegistry([makeBackend({ id: "claude", run })]);
      const request = {
        language,
        authorBackend: "codex",
        location: { kind: "local" as const },
        cwd: "/tmp/repo",
        goal: "Fix the empty input crash",
        summary: "Added a guard",
        spec: "Fix P1 findings",
        attempt: 1,
        signal: new AbortController().signal,
      };
      const review = await runCrossModelReview(registry, request);

      const input = run.mock.calls[0][0];
      expect(input.readOnly).toBe(true);
      expect(review?.verdict).toBe("unsure");
      if (language === "en") {
        expect(input.prompt).toContain("Respond in English");
        expect(input.prompt + review?.findings).not.toMatch(/\p{Script=Han}/u);
      } else {
        expect(input.prompt).toContain("交叉审核员");
        expect(review?.findings).toContain("审核员没有给出可读的结论");
      }

      run.mockResolvedValueOnce({
        sessionId: "review-session",
        text: 'Checked the diff.\n{"verdict":"approve","findings":"The guard handles empty input."}',
      });
      await expect(runCrossModelReview(registry, request)).resolves.toMatchObject({
        verdict: "approve", findings: "The guard handles empty input.",
      });
    });

    it("skips unavailable, same-vendor, non-readOnly, and wrong-location backends", async () => {
      const codex = makeBackend({ id: "codex" });
      const claudeUnavailable = makeBackend({
        id: "claude",
        availability: async () => ({ ok: false, reason: "not logged in" }),
      });
      const unsafeBackend = makeBackend({
        id: "unsafe",
        capabilities: {
          enforcesReadOnly: false,
          resume: true,
          approvals: true,
          questions: true,
          locations: ["local", "ssh"],
        },
      });
      const localOnly = makeBackend({
        id: "local-only",
        capabilities: {
          enforcesReadOnly: true,
          resume: true,
          approvals: true,
          questions: true,
          locations: ["local"],
        },
      });
      const registry = new AgentBackendRegistry([
        codex,
        claudeUnavailable,
        unsafeBackend,
        localOnly,
      ]);

      const sshReviewer = await selectCrossReviewer(
        registry,
        "codex",
        { kind: "ssh", host: sampleHost },
        "claude",
      );
      expect(sshReviewer).toBeUndefined();

      const localReviewer = await selectCrossReviewer(
        registry,
        "codex",
        { kind: "local" },
        "claude",
      );
      expect(localReviewer?.id).toBe("local-only");
    });

    it("returns undefined gracefully when no alternate read-only backend is available", async () => {
      const onlyCodex = new AgentBackendRegistry([makeBackend({ id: "codex" })]);
      const runner = new AutopilotVerificationRunner(onlyCodex);
      const review = await runner.runCrossReview({
        authorBackend: "codex",
        location: { kind: "local" },
        cwd: "/tmp/repo",
        goal: "Refactor",
        summary: "Done",
        attempt: 1,
        signal: new AbortController().signal,
      });
      expect(review).toBeUndefined();
    });
  });
});
