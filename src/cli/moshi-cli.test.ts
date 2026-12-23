import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AutopilotFinding,
  RunVerificationRecord,
  SubWorkerRecord,
} from "../shared/autopilot-contracts";
import {
  agentCliEnv,
  ControlServer,
  type ControlServerHandlers,
} from "../main/autopilot/ControlServer";
import { runMoshiCli, type MoshiCliIo } from "./moshi-cli";

function createTestIo(overrides: Partial<MoshiCliIo> = {}) {
  let stdout = "";
  let stderr = "";
  const io: MoshiCliIo = {
    stdout: (chunk: string) => {
      stdout += chunk;
    },
    stderr: (chunk: string) => {
      stderr += chunk;
    },
    ...overrides,
  };
  return {
    io,
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

// Let the real ControlServer authenticate and dispatch HTTP requests without binding a port.
function inMemoryControlFetch(): typeof fetch {
  let listener: Server;
  vi.spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args: unknown[]) {
    listener = this;
    const ready = args.at(-1);
    if (typeof ready === "function") ready();
    return this;
  });
  vi.spyOn(Server.prototype, "address").mockReturnValue({
    address: "127.0.0.1", family: "IPv4", port: 43981,
  });
  vi.spyOn(Server.prototype, "close").mockImplementation(function (this: Server, done) {
    done?.();
    return this;
  });
  return async (input, init) => {
    const url = new URL(String(input));
    const requestHeaders: Record<string, string> = { host: url.host };
    new Headers(init?.headers).forEach((value, key) => { requestHeaders[key] = value; });
    const request = Object.assign(
      Readable.from(typeof init?.body === "string" ? [Buffer.from(init.body)] : []),
      {
        url: url.pathname + url.search,
        method: init?.method ?? "GET",
        headers: requestHeaders,
      },
    );
    return new Promise<Response>((resolve, reject) => {
      let status = 200;
      let headers: Record<string, string> = {};
      const response = {
        writableEnded: false,
        writeHead(code: number, fields: Record<string, string>) {
          status = code;
          headers = fields;
          return this;
        },
        end(body: string) {
          this.writableEnded = true;
          resolve(new Response(body, { status, headers }));
        },
      };
      if (!listener.emit("request", request, response)) reject(new Error("No ControlServer request listener"));
    });
  };
}

function createMockHandlers(): ControlServerHandlers & {
  status: ReturnType<typeof vi.fn<ControlServerHandlers["status"]>>;
  spawnWorker: ReturnType<typeof vi.fn<ControlServerHandlers["spawnWorker"]>>;
  waitWorker: ReturnType<typeof vi.fn<ControlServerHandlers["waitWorker"]>>;
  ask: ReturnType<typeof vi.fn<ControlServerHandlers["ask"]>>;
  verify: ReturnType<typeof vi.fn<ControlServerHandlers["verify"]>>;
  addFinding: ReturnType<typeof vi.fn<ControlServerHandlers["addFinding"]>>;
  browser: ReturnType<typeof vi.fn<ControlServerHandlers["browser"]>>;
} {
  return {
    status: vi.fn(async (runId: string) => ({
      runId,
      state: "running",
      project: "moshi-hub",
      branch: "moshi/ap-1234",
      rounds: 3,
      maxRounds: 20,
    })),
    spawnWorker: vi.fn(
      async (runId, _depth, req): Promise<SubWorkerRecord> => ({
        id: "wrk-77",
        parentRunId: runId,
        backend: (req.backend as SubWorkerRecord["backend"]) ?? "codex",
        prompt: req.prompt,
        readOnly: Boolean(req.readOnly),
        cwd: "/tmp/wt/wrk-77",
        state: "running",
        createdAt: "2026-11-25T10:10:00.000Z",
      }),
    ),
    waitWorker: vi.fn(
      async (runId, workerId): Promise<SubWorkerRecord> => ({
        id: workerId,
        parentRunId: runId,
        backend: "codex",
        prompt: "run tests",
        readOnly: true,
        cwd: "/tmp/wt/wrk-77",
        state: "completed",
        result: "Found 2 issues in parser.ts",
        createdAt: "2026-11-25T10:10:00.000Z",
        finishedAt: "2026-11-25T10:10:12.000Z",
      }),
    ),
    ask: vi.fn(async () => ({
      decisionId: "dec-99",
      answer: "Keep nullable",
    })),
    verify: vi.fn(
      async (_runId, commands): Promise<RunVerificationRecord> => ({
        passed: true,
        attempt: 2,
        at: "2026-11-25T10:11:00.000Z",
        checks: (commands ?? ["npm run typecheck"]).map((command) => ({
          command,
          exitCode: 0,
          output: "clean",
          durationMs: 120,
        })),
      }),
    ),
    addFinding: vi.fn(
      async (runId, req): Promise<AutopilotFinding> => ({
        id: "fnd-55",
        runId,
        severity: req.severity,
        title: req.title,
        file: req.file,
        line: req.line,
        evidence: req.evidence,
        reproduced: Boolean(req.reproduced),
        createdAt: "2026-11-25T10:12:00.000Z",
      }),
    ),
    browser: vi.fn(async (_runId, req) => {
      if (req.action === "open") return { opened: req.url };
      if (req.action === "inspect") {
        return { url: "http://127.0.0.1:5173", selector: "button.primary", tagName: "BUTTON" };
      }
      return { screenshotDataUrl: "data:image/png;base64,iVBORw0KGgo=" };
    }),
  };
}

describe("moshi-cli", () => {
  const servers: ControlServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) await server.stop();
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function startFixture(options?: { readOnly?: boolean; depth?: number }) {
    vi.stubGlobal("fetch", inMemoryControlFetch());
    const handlers = createMockHandlers();
    const server = new ControlServer(handlers);
    servers.push(server);
    await server.start();
    const grant = server.issueGrant("run-cli-1", options?.depth ?? 0, options?.readOnly ?? false);
    const env = agentCliEnv(grant, "node src/cli/moshi-cli.ts");
    return { server, handlers, grant, env };
  }

  it("prints help for --help, -h, and empty argv", async () => {
    for (const args of [["--help"], ["-h"], ["help"], []]) {
      const t = createTestIo();
      const code = await runMoshiCli(args, {}, t.io);
      expect(code).toBe(0);
      expect(t.getStdout()).toContain("ELO Autopilot CLI");
      expect(t.getStdout()).toContain("elo [--json] <command> [options]");
      expect(t.getStdout()).toContain("moshi [--json] <command> [options]");
      expect(t.getStdout()).toContain("skills get moshi-cli");
      expect(t.getStderr()).toBe("");
    }
  });

  it("prints bundled SKILL.md offline without requiring MOSHI_API_URL or MOSHI_RUN_TOKEN", async () => {
    const plain = createTestIo();
    const plainCode = await runMoshiCli(["skills", "get", "moshi-cli"], {}, plain.io);
    expect(plainCode).toBe(0);
    expect(plain.getStdout()).toContain("name: moshi-cli");
    expect(plain.getStdout()).toContain("moshi finding add");
    expect(plain.getStderr()).toBe("");

    const json = createTestIo();
    const jsonCode = await runMoshiCli(["skills", "get", "moshi-cli", "--json"], {}, json.io);
    expect(jsonCode).toBe(0);
    const parsed = JSON.parse(json.getStdout()) as {
      ok: boolean;
      result: { name: string; content: string };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.result.name).toBe("moshi-cli");
    expect(parsed.result.content).toContain("name: moshi-cli");

    const unknown = createTestIo();
    const unknownCode = await runMoshiCli(["skills", "get", "nonexistent", "--json"], {}, unknown.io);
    expect(unknownCode).toBe(1);
    expect(JSON.parse(unknown.getStdout())).toMatchObject({ ok: false });
  });

  it("executes status in human mode and --json mode (leading and trailing flag)", async () => {
    const { env, handlers } = await startFixture();

    const human = createTestIo();
    expect(await runMoshiCli(["status"], env, human.io)).toBe(0);
    expect(human.getStdout()).toContain("ELO Autopilot Status:");
    expect(human.getStdout()).toContain("runId: run-cli-1");

    const trailingJson = createTestIo();
    expect(await runMoshiCli(["status", "--json"], env, trailingJson.io)).toBe(0);
    expect(JSON.parse(trailingJson.getStdout())).toEqual({
      ok: true,
      result: {
        runId: "run-cli-1",
        state: "running",
        project: "moshi-hub",
        branch: "moshi/ap-1234",
        rounds: 3,
        maxRounds: 20,
      },
    });

    const leadingJson = createTestIo();
    expect(await runMoshiCli(["--json", "status"], env, leadingJson.io)).toBe(0);
    expect(JSON.parse(leadingJson.getStdout())).toMatchObject({
      ok: true,
      result: { runId: "run-cli-1" },
    });
    expect(handlers.status).toHaveBeenCalledTimes(3);
  });

  it("executes worker spawn and worker wait (converting --timeout seconds to ms)", async () => {
    const { env, handlers } = await startFixture();

    const spawnJson = createTestIo();
    const spawnCode = await runMoshiCli(
      [
        "worker",
        "spawn",
        "--prompt",
        "Check auth middleware",
        "--backend",
        "claude",
        "--read-only",
        "--worktree",
        "--json",
      ],
      env,
      spawnJson.io,
    );
    expect(spawnCode).toBe(0);
    expect(JSON.parse(spawnJson.getStdout())).toMatchObject({
      ok: true,
      result: { id: "wrk-77", backend: "claude", readOnly: true },
    });
    expect(handlers.spawnWorker).toHaveBeenCalledWith("run-cli-1", 0, {
      prompt: "Check auth middleware",
      backend: "claude",
      readOnly: true,
      worktree: true,
    });

    const waitJson = createTestIo();
    const waitCode = await runMoshiCli(
      ["worker", "wait", "wrk-77", "--timeout", "12.5", "--json"],
      env,
      waitJson.io,
    );
    expect(waitCode).toBe(0);
    expect(JSON.parse(waitJson.getStdout())).toMatchObject({
      ok: true,
      result: { id: "wrk-77", state: "completed", result: "Found 2 issues in parser.ts" },
    });
    expect(handlers.waitWorker).toHaveBeenCalledWith("run-cli-1", "wrk-77", 12_500);

    const waitHuman = createTestIo();
    expect(await runMoshiCli(["worker", "wait", "wrk-77"], env, waitHuman.io)).toBe(0);
    expect(waitHuman.getStdout()).toContain("Worker wrk-77 finished (completed)");
    expect(waitHuman.getStdout()).toContain("Found 2 issues in parser.ts");
  });

  it("surfaces read-only 403 refusal cleanly in both JSON and human modes", async () => {
    const { env } = await startFixture({ readOnly: true });

    const jsonOut = createTestIo();
    expect(
      await runMoshiCli(["worker", "spawn", "--prompt", "rewrite files", "--json"], env, jsonOut.io),
    ).toBe(1);
    const payload = JSON.parse(jsonOut.getStdout()) as { ok: boolean; error: string };
    expect(payload.ok).toBe(false);
    expect(payload.error).toMatch(/read-only/i);

    const humanOut = createTestIo();
    expect(
      await runMoshiCli(["worker", "spawn", "--prompt", "rewrite files"], env, humanOut.io),
    ).toBe(1);
    expect(humanOut.getStderr()).toMatch(/read-only/i);
  });

  it("executes ask with repeatable --option and --no-custom", async () => {
    const { env, handlers } = await startFixture();

    const res = createTestIo();
    const code = await runMoshiCli(
      [
        "ask",
        "--title=Schema choice",
        "--question",
        "Keep email nullable?",
        "--option",
        "Keep nullable",
        "--option",
        "Backfill",
        "--no-custom",
        "--json",
      ],
      env,
      res.io,
    );
    expect(code).toBe(0);
    expect(JSON.parse(res.getStdout())).toEqual({
      ok: true,
      result: { decisionId: "dec-99", answer: "Keep nullable" },
    });
    expect(handlers.ask).toHaveBeenCalledWith("run-cli-1", {
      title: "Schema choice",
      question: "Keep email nullable?",
      options: ["Keep nullable", "Backfill"],
      allowCustom: false,
    });

    // Default allowCustom is true when --no-custom is omitted.
    const defaultCustom = createTestIo();
    expect(
      await runMoshiCli(
        ["ask", "--title", "Confirm", "--question", "Proceed?"],
        env,
        defaultCustom.io,
      ),
    ).toBe(0);
    expect(handlers.ask).toHaveBeenLastCalledWith("run-cli-1", {
      title: "Confirm",
      question: "Proceed?",
      allowCustom: true,
    });
    expect(defaultCustom.getStdout()).toContain("Decision dec-99 answered:");
  });

  it("executes verify with default commands and multiple --command flags", async () => {
    const { env, handlers } = await startFixture();

    const defaultRun = createTestIo();
    expect(await runMoshiCli(["verify"], env, defaultRun.io)).toBe(0);
    expect(handlers.verify).toHaveBeenCalledWith("run-cli-1", undefined, false);
    expect(defaultRun.getStdout()).toContain("Verification PASSED");

    const customRun = createTestIo();
    expect(
      await runMoshiCli(
        [
          "verify",
          "--command",
          "npm run typecheck",
          "--command",
          "npx vitest run",
          "--json",
        ],
        env,
        customRun.io,
      ),
    ).toBe(0);
    expect(handlers.verify).toHaveBeenCalledWith("run-cli-1", [
      "npm run typecheck",
      "npx vitest run",
    ], false);
    expect(JSON.parse(customRun.getStdout())).toMatchObject({
      ok: true,
      result: { passed: true, attempt: 2 },
    });
  });

  it("executes finding add with optional file, line, and --reproduced", async () => {
    const { env, handlers } = await startFixture();

    const out = createTestIo();
    const code = await runMoshiCli(
      [
        "finding",
        "add",
        "--title",
        "SQL injection in query builder",
        "--severity",
        "high",
        "--evidence",
        "Unescaped user input interpolated at buildQuery()",
        "--file",
        "src/db/query.ts",
        "--line",
        "42",
        "--reproduced",
        "--json",
      ],
      env,
      out.io,
    );
    expect(code).toBe(0);
    expect(JSON.parse(out.getStdout())).toMatchObject({
      ok: true,
      result: {
        id: "fnd-55",
        severity: "high",
        file: "src/db/query.ts",
        line: 42,
        reproduced: true,
      },
    });
    expect(handlers.addFinding).toHaveBeenCalledWith("run-cli-1", {
      title: "SQL injection in query builder",
      severity: "high",
      evidence: "Unescaped user input interpolated at buildQuery()",
      file: "src/db/query.ts",
      line: 42,
      reproduced: true,
    });

    const human = createTestIo();
    expect(
      await runMoshiCli(
        [
          "finding",
          "add",
          "--title",
          "Unused cache key",
          "--severity",
          "low",
          "--evidence",
          "Key never read",
        ],
        env,
        human.io,
      ),
    ).toBe(0);
    expect(human.getStdout()).toContain("[LOW] Unused cache key");
  });

  it("executes browser open, inspect, and screenshot", async () => {
    const { env, handlers } = await startFixture();

    const openOut = createTestIo();
    expect(
      await runMoshiCli(["browser", "open", "http://127.0.0.1:5173", "--json"], env, openOut.io),
    ).toBe(0);
    expect(JSON.parse(openOut.getStdout())).toEqual({
      ok: true,
      result: { opened: "http://127.0.0.1:5173" },
    });

    const inspectOut = createTestIo();
    expect(await runMoshiCli(["browser", "inspect", "--json"], env, inspectOut.io)).toBe(0);
    expect(JSON.parse(inspectOut.getStdout())).toMatchObject({
      ok: true,
      result: { selector: "button.primary" },
    });

    const shotOut = createTestIo();
    expect(await runMoshiCli(["browser", "screenshot", "--json"], env, shotOut.io)).toBe(0);
    expect(JSON.parse(shotOut.getStdout())).toMatchObject({
      ok: true,
      result: { screenshotDataUrl: "data:image/png;base64,iVBORw0KGgo=" },
    });

    expect(handlers.browser).toHaveBeenCalledTimes(3);
  });

  it("handles missing env vars, invalid flags, and unreachable server cleanly", async () => {
    const missingUrl = createTestIo();
    expect(await runMoshiCli(["status", "--json"], { MOSHI_RUN_TOKEN: "tok" }, missingUrl.io)).toBe(
      1,
    );
    expect(JSON.parse(missingUrl.getStdout())).toMatchObject({
      ok: false,
      error: expect.stringContaining("MOSHI_API_URL"),
    });

    const missingTok = createTestIo();
    expect(
      await runMoshiCli(
        ["status", "--json"],
        { MOSHI_API_URL: "http://127.0.0.1:9999" },
        missingTok.io,
      ),
    ).toBe(1);
    expect(JSON.parse(missingTok.getStdout())).toMatchObject({
      ok: false,
      error: expect.stringContaining("MOSHI_RUN_TOKEN"),
    });

    const badLine = createTestIo();
    expect(
      await runMoshiCli(
        [
          "finding",
          "add",
          "--title",
          "Bug",
          "--severity",
          "medium",
          "--evidence",
          "proof",
          "--line",
          "abc",
          "--json",
        ],
        { MOSHI_API_URL: "http://127.0.0.1:9999", MOSHI_RUN_TOKEN: "tok" },
        badLine.io,
      ),
    ).toBe(1);
    expect(JSON.parse(badLine.getStdout())).toMatchObject({
      ok: false,
      error: expect.stringContaining("--line"),
    });

    const badTimeout = createTestIo();
    expect(
      await runMoshiCli(
        ["worker", "wait", "wrk-1", "--timeout", "-5", "--json"],
        { MOSHI_API_URL: "http://127.0.0.1:9999", MOSHI_RUN_TOKEN: "tok" },
        badTimeout.io,
      ),
    ).toBe(1);
    expect(JSON.parse(badTimeout.getStdout())).toMatchObject({
      ok: false,
      error: expect.stringContaining("--timeout"),
    });

    const badCmd = createTestIo();
    expect(await runMoshiCli(["unknown-cmd", "--json"], {}, badCmd.io)).toBe(1);
    expect(JSON.parse(badCmd.getStdout())).toMatchObject({
      ok: false,
      error: expect.stringContaining("Unknown command"),
    });

    const networkErr = createTestIo({
      fetch: vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    });
    expect(
      await runMoshiCli(
        ["status", "--json"],
        { MOSHI_API_URL: "http://127.0.0.1:1", MOSHI_RUN_TOKEN: "tok" },
        networkErr.io,
      ),
    ).toBe(1);
    expect(JSON.parse(networkErr.getStdout())).toMatchObject({
      ok: false,
      error: expect.stringContaining("ECONNREFUSED"),
    });
  });

  it.each([
    ["status", "-h"], ["worker"], ["worker", "spawn", "--help"], ["worker", "wait", "-h"],
    ["ask", "--help"], ["verify", "-h"], ["finding"], ["finding", "add", "--help"],
    ["browser"], ["browser", "open", "--help"], ["browser", "inspect", "-h"],
    ["skills"], ["skills", "get", "-h"],
  ].map((args) => [args.join(" "), args] as const))("shows help for %s before validating API credentials", async (_label, args) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const out = createTestIo({ fetch });
    expect(await runMoshiCli(args, {}, out.io)).toBe(0);
    expect(out.getStdout()).toContain("Usage:");
    expect(out.getStderr()).toBe("");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { args: ["status", "-x"], error: "Unknown option: -x" },
    { args: ["status", "--other"], error: "Unknown option: --other" },
    { args: ["status", "--help=false"], error: "Flag --help does not take a value." },
    { args: ["status", "--", "--json"], error: "Unexpected argument: --json" },
    { args: ["worker", "spawn", "--prompt"], error: "Missing value for option --prompt." },
    { args: ["worker", "spawn", "--prompt= "], error: "Missing required option: --prompt <value>" },
    { args: ["worker", "wait"], error: "Missing required <workerId>" },
    { args: ["worker", "cancel"], error: "Unknown worker subcommand: cancel." },
    { args: ["finding", "show"], error: "Unknown finding subcommand: show." },
    { args: ["finding", "add", "--title=t", "--severity=critical"], error: "--severity must be one of" },
    { args: ["finding", "add", "--title=t", "--severity=low", "--evidence=e", "--line=0"], error: "--line must be a positive integer." },
    { args: ["browser", "open"], error: "Missing required <url>" },
    { args: ["browser", "close"], error: "Unknown browser subcommand: close." },
    { args: ["skills", "list"], error: "Unknown skills subcommand: list." },
    { args: ["skills", "get"], error: "Missing skill name." },
  ])("rejects invalid CLI usage $args without making an HTTP request", async ({ args, error }) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const out = createTestIo({ fetch });
    expect(await runMoshiCli(args, {}, out.io)).toBe(1);
    expect(out.getStdout()).toBe("");
    expect(out.getStderr()).toContain(`Error: ${error}`);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps flag-shaped values literal and sends the expected scoped JSON requests", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
      Response.json({ ok: true, result: { id: "w1", cwd: "/work" } }),
    );
    const env = { MOSHI_API_URL: " http://127.0.0.1:43981/// ", MOSHI_RUN_TOKEN: " token " };
    const spawn = createTestIo({ fetch });
    expect(await runMoshiCli(["worker", "spawn", "--prompt", "--json", "--backend= "], env, spawn.io)).toBe(0);
    expect(spawn.getStdout()).toBe("Spawned worker w1\n  backend: default\n  state: running\n  readOnly: false\n  cwd: /work\n");
    expect(spawn.getStderr()).toBe("");
    expect(fetch).toHaveBeenLastCalledWith("http://127.0.0.1:43981/v1/worker/spawn", {
      method: "POST",
      headers: {
        authorization: "Bearer token", accept: "application/json",
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({ prompt: "--json" }),
    });

    const wait = createTestIo({ fetch });
    expect(await runMoshiCli(["--json", "worker", "wait", "--", "--json"], env, wait.io)).toBe(0);
    expect(fetch).toHaveBeenLastCalledWith(
      "http://127.0.0.1:43981/v1/worker/wait",
      expect.objectContaining({ body: JSON.stringify({ workerId: "--json" }) }),
    );
    expect(JSON.parse(wait.getStdout())).toEqual({ ok: true, result: { id: "w1", cwd: "/work" } });
  });

  it("renders failed verification checks, worker errors and browser data without treating a completed request as a transport failure", async () => {
    const { env, handlers } = await startFixture();
    handlers.verify.mockResolvedValueOnce({
      passed: false, attempt: 3, at: "2026-11-25T10:11:00.000Z",
      checks: [
        { command: "npm run typecheck", exitCode: 2, output: " first error\nsecond error ", durationMs: 9 },
        { command: "npx vitest run", exitCode: 0, output: "pass", durationMs: 6 },
      ],
    });
    handlers.waitWorker.mockResolvedValueOnce({
      id: "wrk-77", parentRunId: "run-cli-1", backend: "codex", prompt: "run tests", readOnly: true,
      cwd: "/work", state: "failed", error: "worker exited", createdAt: "2026-11-25T10:10:00.000Z",
    });
    const verify = createTestIo();
    expect(await runMoshiCli(["verify", "--command", "  ", "--command= npm run typecheck "], env, verify.io)).toBe(0);
    expect(handlers.verify).toHaveBeenLastCalledWith("run-cli-1", ["npm run typecheck"], false);
    expect(verify.getStdout()).toBe(
      "Verification FAILED (attempt #3)\n  [FAIL (exit 2)] npm run typecheck 9ms\n" +
      "    first error\n    second error\n  [PASS] npx vitest run 6ms\n",
    );
    const wait = createTestIo();
    expect(await runMoshiCli(["worker", "wait", "wrk-77"], env, wait.io)).toBe(0);
    expect(wait.getStdout()).toBe("Worker wrk-77 finished (failed)\nError: worker exited\n");
    const browser = createTestIo();
    expect(await runMoshiCli(["browser", "inspect"], env, browser.io)).toBe(0);
    expect(JSON.parse(browser.getStdout())).toMatchObject({ selector: "button.primary" });
    expect(browser.getStderr()).toBe("");
  });

  it.each([
    { status: 502, body: " bad gateway ", statusText: "Bad Gateway", error: "bad gateway" },
    { status: 503, body: "", statusText: "Service Unavailable", error: "HTTP 503 Service Unavailable" },
    { status: 200, body: '{"ok":false}', statusText: "OK", error: "ControlServer returned ok: false." },
  ])("returns exit 1 and a JSON error for $status with body $body", async ({ status, body, statusText, error }) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(body, { status, statusText }));
    const out = createTestIo({ fetch });
    expect(await runMoshiCli(["--json", "status"], { MOSHI_API_URL: "http://127.0.0.1", MOSHI_RUN_TOKEN: "tok" }, out.io)).toBe(1);
    expect(JSON.parse(out.getStdout())).toEqual({ ok: false, error });
    expect(out.getStderr()).toBe("");
  });

  it("preserves the final newline for text replies and displays scalar and nested status values", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response("proxy ready\n"))
      .mockResolvedValueOnce(Response.json({ ok: true, result: null }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: { worktree: { path: "/work" }, budget: 4 } }));
    const env = { MOSHI_API_URL: "http://127.0.0.1", MOSHI_RUN_TOKEN: "tok" };
    for (const text of ["proxy ready\n", "null\n", 'ELO Autopilot Status:\n  worktree: {"path":"/work"}\n  budget: 4\n']) {
      const out = createTestIo({ fetch });
      expect(await runMoshiCli(["status"], env, out.io)).toBe(0);
      expect(out.getStdout()).toBe(text);
    }
  });

  it("prefers an explicit skill path, falls back to the environment path, and reads without fetching", async () => {
    const dir = await mkdtemp(join(tmpdir(), "moshi-cli-skill-"));
    try {
      const explicitPath = join(dir, "explicit.md");
      const envPath = join(dir, "env.md");
      await writeFile(explicitPath, "# explicit");
      await writeFile(envPath, "# environment\n");
      const env = { MOSHI_SKILL_PATH: envPath };
      const fetch = vi.fn<typeof globalThis.fetch>();
      const explicit = createTestIo({ skillFilePath: explicitPath, fetch });
      const fallback = createTestIo({ skillFilePath: join(dir, "missing.md"), fetch });
      const args = ["skills", "get", "moshi-cli"];
      expect(await runMoshiCli(args, env, explicit.io)).toBe(0);
      expect(explicit.getStdout()).toBe("# explicit\n");
      expect(await runMoshiCli(args, env, fallback.io)).toBe(0);
      expect(fallback.getStdout()).toBe("# environment\n");
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("propagates help and malformed usage to the operating-system exit status", () => {
    const entry = fileURLToPath(new URL("./moshi-cli.ts", import.meta.url));
    const options = { encoding: "utf8", timeout: 3000, env: { SystemRoot: process.env.SystemRoot } } as const;
    const help = spawnSync(process.execPath, [entry, "--help"], options);
    expect(help.error).toBeUndefined();
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("ELO Autopilot CLI");
    expect(help.stderr).toBe("");

    const invalid = spawnSync(process.execPath, [entry, "browser", "open", "--json"], options);
    expect(invalid.error).toBeUndefined();
    expect(invalid.status).toBe(1);
    expect(JSON.parse(invalid.stdout)).toEqual({
      ok: false, error: "Missing required <url> argument for `moshi browser open`.",
    });
    expect(invalid.stderr).toBe("");
  });
});

describe("elo standalone project commands", () => {
  let root: string;
  let childDirectory: string;
  const fetch = vi.fn<typeof globalThis.fetch>();
  const env = { PATH: "", SystemRoot: process.env.SystemRoot };

  beforeEach(async () => {
    fetch.mockClear();
    root = await mkdtemp(join(tmpdir(), "elo-cli-"));
    childDirectory = join(root, "nested");
    await mkdir(childDirectory);
    await writeFile(join(root, ".git"), "gitdir: /unused");
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    expect(fetch).not.toHaveBeenCalled();
  });

  async function cli(args: string[], cwd = childDirectory, environment = env) {
    const { io, getStdout, getStderr } = createTestIo({ cwd, fetch });
    const code = await runMoshiCli(args, environment, io);
    return { code, stdout: getStdout(), stderr: getStderr() };
  }

  it("initializes the checkout root and only replaces the contract with --force", async () => {
    const path = join(root, "elo.yaml");
    expect(await cli(["init"])).toMatchObject({ code: 0, stdout: `Created ${path}\n` });
    const scaffold = await readFile(path, "utf8");
    expect(scaffold).toContain("version: 1");
    expect(scaffold).toContain("# Commit");
    await writeFile(path, "version: 1\nname: Existing\n");
    expect(await cli(["init"])).toMatchObject({ code: 1, stderr: expect.stringContaining("--force") });
    expect(await readFile(path, "utf8")).toContain("Existing");
    expect(await cli(["--json", "init", "--force"])).toEqual({
      code: 0, stdout: `${JSON.stringify({ ok: true, result: { path } })}\n`, stderr: "",
    });
    expect(await readFile(path, "utf8")).toBe(scaffold);
  });

  it("validates nearest, explicit file and explicit directory paths", async () => {
    expect(await cli(["validate"])).toMatchObject({ code: 1, stderr: expect.stringContaining("elo init") });
    const path = join(root, "elo.yaml");
    await writeFile(path, "version: 1\nname: Demo\n");
    for (const args of [["validate"], ["validate", "../elo.yaml"], ["validate", ".."]]) {
      const output = await cli([...args, "--json"]);
      expect(output).toMatchObject({ code: 0, stderr: "" });
      expect(JSON.parse(output.stdout)).toEqual({ ok: true, result: { valid: true, path, version: 1 } });
    }
    await writeFile(path, "version: 1\nname: Demo\nverify:\n  timeoutSeconds: 0\n");
    const invalid = await cli(["validate", "--json"]);
    expect(invalid).toMatchObject({ code: 1, stderr: "" });
    expect(JSON.parse(invalid.stdout)).toEqual({ ok: false, error: expect.stringContaining("elo.yaml:4: verify.timeoutSeconds") });
  });

  it.each([
    ["additionalReadPaths", "/"], ["additionalWritePaths", "C:/"], ["additionalReadPaths", "C:\\"],
  ])("rejects %s with filesystem root %j", async (field, grant) => {
    await writeFile(join(root, "elo.yaml"), `version: 1\nname: Demo\nsandbox:\n  ${field}: [${JSON.stringify(grant)}]\n`);
    const result = await cli(["validate", "--json"]);
    expect(result).toMatchObject({ code: 1, stderr: "" });
    expect(JSON.parse(result.stdout)).toEqual({
      ok: false, error: expect.stringContaining(`elo.yaml:4: sandbox.${field}[0]: Sandbox grants cannot use the filesystem root`),
    });
  });

  it.skipIf(process.platform === "win32")("rejects paths that resolve to the filesystem root from the contract directory", async () => {
    await symlink("/", join(root, "root-link"));
    await writeFile(join(root, "elo.yaml"), "version: 1\nname: Demo\nsandbox:\n  additionalWritePaths: [root-link]\n");
    await expect(cli(["validate"])).resolves.toMatchObject({
      code: 1, stderr: expect.stringContaining("sandbox.additionalWritePaths[0]: Sandbox grants cannot use the filesystem root"),
    });
  });

  it("reports doctor checks without launching the agent CLIs", async () => {
    const bin = join(root, "bin");
    await mkdir(bin);
    const extension = process.platform === "win32" ? ".EXE" : "";
    for (const name of ["git", "codex"]) {
      await writeFile(join(bin, name + extension), "This fixture is never executed", { mode: 0o755 });
    }
    const environment = { ...env, PATH: bin };
    const result = await cli(["doctor", "--json"], childDirectory, environment);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      result: {
        healthy: true, node: { supported: true }, git: true, projectContract: "missing",
        agents: { codex: true, claude: false, gemini: false, opencode: false },
        sandbox: { status: expect.stringMatching(/missing|unsupported/u) },
      },
    });
    await writeFile(join(root, "elo.yaml"), "version: 2\nname: Demo\n");
    expect(await cli(["doctor"], childDirectory, environment)).toMatchObject({
      code: 1, stdout: expect.stringContaining("elo.yaml invalid. Run 'elo validate' for details."),
    });
  });

  it("prints a diagnostic report or writes it in the format selected by the file extension", async () => {
    expect(await cli(["diagnose"])).toMatchObject({ code: 0, stdout: expect.stringContaining("# ELO diagnostics") });
    const result = await cli(["diagnose", "--json"]);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true, result: { version: 1, environment: { os: process.platform }, projectContract: "missing" },
    });
    expect(await cli(["diagnose", "--out", "report.json"])).toMatchObject({ code: 0, stdout: expect.stringContaining("report.json") });
    expect(JSON.parse(await readFile(join(childDirectory, "report.json"), "utf8"))).toMatchObject({
      version: 1, projectContract: "missing",
    });
    expect(await cli(["diagnose", "--out=report.md"])).toMatchObject({ code: 0 });
    expect(await readFile(join(childDirectory, "report.md"), "utf8")).toContain("# ELO diagnostics");
    expect(await cli(["diagnose", "--out", "report.md"])).toMatchObject({ code: 1, stderr: expect.stringContaining("EEXIST") });
    expect(await cli(["diagnose", "--out", "--json"])).toMatchObject({ code: 1, stderr: expect.stringContaining("Missing value") });
  });

  it("runs verification from the contract directory and propagates the first failure", async () => {
    const path = join(root, "elo.yaml");
    await writeFile(path, "version: 1\nname: Demo\nverify:\n  commands:\n    - echo verified > proof.txt\n    - echo second\n");
    const pass = await cli(["run", "--headless", "--json"]);
    expect(pass.code).toBe(0);
    expect(JSON.parse(pass.stdout)).toMatchObject({ ok: true, result: { passed: true, checks: [{ exitCode: 0 }, { output: "second" }] } });
    expect(await readFile(join(root, "proof.txt"), "utf8")).toContain("verified");
    await writeFile(path, 'version: 1\nname: Demo\nverify:\n  commands: ["exit 7", "echo skipped"]\n');
    const fail = await cli(["run", "--headless", "..", "--json"]);
    expect(fail.code).toBe(7);
    expect(JSON.parse(fail.stdout)).toMatchObject({ ok: true, result: { passed: false, checks: [{ exitCode: 7 }] } });
    expect(fail.stdout).not.toContain("skipped");
  });

  it("requires --headless and refuses to run with unsupported isolation", async () => {
    const path = join(root, "elo.yaml");
    await writeFile(path, "version: 1\nname: Demo\nsandbox:\n  network: none\nverify:\n  commands: [echo must not run]\n");
    expect(await cli(["run"])).toMatchObject({ code: 1, stderr: expect.stringContaining("--headless") });
    expect(await cli(["run", "--headless"])).toMatchObject({
      code: 1, stderr: expect.stringContaining("cannot enforce the sandbox policy"), stdout: "",
    });
    await writeFile(path, "version: 1\nname: Demo\n");
    expect(await cli(["run", "--headless"])).toMatchObject({ code: 1, stderr: expect.stringContaining("verify.commands") });
  });

  it.skipIf(process.platform === "win32")("times out and terminates the verification process group", async () => {
    await writeFile(join(root, "elo.yaml"), "version: 1\nname: Demo\nverify:\n  timeoutSeconds: 1\n  commands: [/bin/sleep 60]\n");
    const result = await cli(["run", "--headless"]);
    expect(result).toMatchObject({ code: 124, stdout: expect.stringContaining("Verification timed out") });
  });
});
