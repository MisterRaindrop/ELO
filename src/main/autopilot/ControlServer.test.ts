import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AutopilotFinding,
  RunVerificationRecord,
  SubWorkerRecord,
} from "../../shared/autopilot-contracts";
import {
  agentCliEnv,
  ControlHttpError,
  ControlServer,
  sshReverseTunnelArgs,
  type ControlServerHandlers,
} from "./ControlServer";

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
      rounds: 2,
      maxRounds: 20,
    })),
    spawnWorker: vi.fn(
      async (runId, _depth, req): Promise<SubWorkerRecord> => ({
        id: "wrk-1",
        parentRunId: runId,
        backend: (req.backend as SubWorkerRecord["backend"]) ?? "claude",
        prompt: req.prompt,
        readOnly: Boolean(req.readOnly),
        cwd: "/tmp/worktree",
        state: "running",
        createdAt: "2026-11-25T10:00:00.000Z",
      }),
    ),
    waitWorker: vi.fn(
      async (runId, workerId): Promise<SubWorkerRecord> => ({
        id: workerId,
        parentRunId: runId,
        backend: "claude",
        prompt: "inspect",
        readOnly: true,
        cwd: "/tmp/worktree",
        state: "completed",
        result: "all clear",
        createdAt: "2026-11-25T10:00:00.000Z",
        finishedAt: "2026-11-25T10:00:05.000Z",
      }),
    ),
    ask: vi.fn(async () => ({
      decisionId: "dec-1",
      answer: "Proceed with option A",
    })),
    verify: vi.fn(
      async (_runId, commands): Promise<RunVerificationRecord> => ({
        passed: true,
        attempt: 1,
        at: "2026-11-25T10:01:00.000Z",
        checks: (commands ?? ["npm test"]).map((command) => ({
          command,
          exitCode: 0,
          output: "ok",
          durationMs: 42,
        })),
      }),
    ),
    addFinding: vi.fn(
      async (runId, req): Promise<AutopilotFinding> => ({
        id: "fnd-1",
        runId,
        severity: req.severity,
        title: req.title,
        file: req.file,
        line: req.line,
        evidence: req.evidence,
        reproduced: Boolean(req.reproduced),
        createdAt: "2026-11-25T10:02:00.000Z",
      }),
    ),
    browser: vi.fn(async (_runId, req) => ({
      action: req.action,
      url: req.url ?? "http://127.0.0.1:5173",
      ok: true,
    })),
  };
}

function rawHttpRequest(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

describe("ControlServer", () => {
  const servers: ControlServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) await server.stop();
    }
  });

  async function startServer(handlers = createMockHandlers()) {
    const server = new ControlServer(handlers);
    servers.push(server);
    const port = await server.start();
    return { server, handlers, port };
  }

  it("binds exclusively on 127.0.0.1 ephemeral port and validates grant preconditions", async () => {
    const handlers = createMockHandlers();
    const server = new ControlServer(handlers);
    servers.push(server);

    expect(server.isRunning).toBe(false);
    expect(server.url).toBe("");
    expect(() => server.issueGrant("run-1")).toThrow(/not running/i);

    const port = await server.start();
    expect(port).toBeGreaterThan(0);
    expect(server.isRunning).toBe(true);
    expect(server.url).toBe(`http://127.0.0.1:${port}`);
    // Calling start() again returns the existing bound port.
    expect(await server.start()).toBe(port);

    expect(() => server.issueGrant("   ")).toThrow(/non-empty/i);
    expect(() => server.issueGrant("run-1", -1)).toThrow(/non-negative integer/i);
    expect(() => server.issueGrant("run-1", 1.5)).toThrow(/non-negative integer/i);
  });

  it("authenticates per-run bearer tokens and supports individual and run-wide revocation", async () => {
    const { server, handlers } = await startServer();
    const grantA1 = server.issueGrant("run-A", 0, false);
    const grantA2 = server.issueGrant("run-A", 1, true);
    const grantB = server.issueGrant("run-B", 0, false);

    // 32 random bytes base64url encoded => 43 chars, unique per grant.
    expect(grantA1.token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(grantA1.token).not.toBe(grantA2.token);
    expect(server.activeGrantCount()).toBe(3);
    expect(server.activeGrantCount("run-A")).toBe(2);

    // Missing or invalid tokens rejected with 401.
    expect((await fetch(`${grantA1.url}/v1/status`)).status).toBe(401);
    expect(
      (await fetch(`${grantA1.url}/v1/status`, { headers: { authorization: "Basic abc" } })).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${grantA1.url}/v1/status`, {
          headers: { authorization: `Bearer ${"x".repeat(43)}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${grantA1.url}/v1/status`, {
          headers: { authorization: "Bearer short" },
        })
      ).status,
    ).toBe(401);

    // Valid token routes with its own scoped runId.
    const okRes = await fetch(`${grantA1.url}/v1/status`, {
      headers: { authorization: `Bearer ${grantA1.token}` },
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      ok: true,
      result: { runId: "run-A", state: "running", rounds: 2, maxRounds: 20 },
    });
    expect(handlers.status).toHaveBeenCalledWith("run-A");

    // Revoking grantA1 does not affect grantA2 or grantB.
    grantA1.revoke();
    expect(server.activeGrantCount("run-A")).toBe(1);
    expect(
      (
        await fetch(`${grantA1.url}/v1/status`, {
          headers: { authorization: `Bearer ${grantA1.token}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${grantA2.url}/v1/status`, {
          headers: { authorization: `Bearer ${grantA2.token}` },
        })
      ).status,
    ).toBe(200);

    // revokeRun invalidates remaining run-A grants while keeping run-B active.
    server.revokeRun("run-A");
    expect(server.activeGrantCount("run-A")).toBe(0);
    expect(
      (
        await fetch(`${grantA2.url}/v1/status`, {
          headers: { authorization: `Bearer ${grantA2.token}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${grantB.url}/v1/status`, {
          headers: { authorization: `Bearer ${grantB.token}` },
        })
      ).status,
    ).toBe(200);
  });

  it("blocks browser Origin and non-loopback Host headers while allowing SSH-forwarded loopback Host", async () => {
    const { server, port } = await startServer();
    const grant = server.issueGrant("run-sec");

    const originRes = await rawHttpRequest({
      port,
      method: "GET",
      path: "/v1/status",
      headers: {
        host: `127.0.0.1:${port}`,
        origin: "https://evil.example",
        authorization: `Bearer ${grant.token}`,
      },
    });
    expect(originRes.status).toBe(403);

    const rebindRes = await rawHttpRequest({
      port,
      method: "GET",
      path: "/v1/status",
      headers: {
        host: "evil.example:1234",
        authorization: `Bearer ${grant.token}`,
      },
    });
    expect(rebindRes.status).toBe(403);

    // Simulated SSH -R tunnel request where remote host connects to 127.0.0.1:<remotePort>.
    const tunnelRes = await rawHttpRequest({
      port,
      method: "GET",
      path: "/v1/status",
      headers: {
        host: "127.0.0.1:44123",
        authorization: `Bearer ${grant.token}`,
      },
    });
    expect(tunnelRes.status).toBe(200);
  });

  it("enforces read-only grant guard on worker/spawn", async () => {
    const { server, handlers } = await startServer();
    const roGrant = server.issueGrant("run-ro", 1, true);
    const rwGrant = server.issueGrant("run-rw", 0, false);

    // Omitting readOnly on a read-only grant -> 403.
    const denied1 = await fetch(`${roGrant.url}/v1/worker/spawn`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${roGrant.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: "edit files" }),
    });
    expect(denied1.status).toBe(403);
    expect(await denied1.json()).toMatchObject({ ok: false });
    expect(handlers.spawnWorker).not.toHaveBeenCalled();

    // Explicit readOnly: false on a read-only grant -> 403.
    const denied2 = await fetch(`${roGrant.url}/v1/worker/spawn`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${roGrant.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: "edit files", readOnly: false }),
    });
    expect(denied2.status).toBe(403);
    expect(handlers.spawnWorker).not.toHaveBeenCalled();

    // Explicit readOnly: true on a read-only grant -> 200 with depth forwarded.
    const allowedRo = await fetch(`${roGrant.url}/v1/worker/spawn`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${roGrant.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: "audit code", backend: "claude", readOnly: true }),
    });
    expect(allowedRo.status).toBe(200);
    expect(handlers.spawnWorker).toHaveBeenCalledWith("run-ro", 1, {
      prompt: "audit code",
      backend: "claude",
      readOnly: true,
    });

    // Write-capable grant may spawn write-capable sub-worker.
    const allowedRw = await fetch(`${rwGrant.url}/v1/worker/spawn`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rwGrant.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: "fix tests", worktree: true }),
    });
    expect(allowedRw.status).toBe(200);
    expect(handlers.spawnWorker).toHaveBeenCalledWith("run-rw", 0, {
      prompt: "fix tests",
      worktree: true,
    });
  });

  it("handles worker/wait, ask, verify, finding/add, and browser endpoints", async () => {
    const { server, handlers } = await startServer();
    const grant = server.issueGrant("run-42", 0, false);
    const headers = {
      authorization: `Bearer ${grant.token}`,
      "content-type": "application/json",
    };

    const waitRes = await fetch(`${grant.url}/v1/worker/wait`, {
      method: "POST",
      headers,
      body: JSON.stringify({ workerId: "wrk-9", timeoutMs: 15_000 }),
    });
    expect(waitRes.status).toBe(200);
    expect(handlers.waitWorker).toHaveBeenCalledWith("run-42", "wrk-9", 15_000);

    const askRes = await fetch(`${grant.url}/v1/ask`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Migration",
        question: "Backfill existing rows?",
        options: ["Yes", "No"],
        allowCustom: false,
      }),
    });
    expect(askRes.status).toBe(200);
    expect(await askRes.json()).toEqual({
      ok: true,
      result: { decisionId: "dec-1", answer: "Proceed with option A" },
    });
    expect(handlers.ask).toHaveBeenCalledWith("run-42", {
      title: "Migration",
      question: "Backfill existing rows?",
      options: ["Yes", "No"],
      allowCustom: false,
    });

    // Verify accepts empty body as well as explicit commands.
    const verifyEmpty = await fetch(`${grant.url}/v1/verify`, {
      method: "POST",
      headers: { authorization: `Bearer ${grant.token}` },
    });
    expect(verifyEmpty.status).toBe(200);
    expect(handlers.verify).toHaveBeenCalledWith("run-42", undefined, false);

    const verifyCmds = await fetch(`${grant.url}/v1/verify`, {
      method: "POST",
      headers,
      body: JSON.stringify({ commands: ["npm run typecheck", "npm test"] }),
    });
    expect(verifyCmds.status).toBe(200);
    expect(handlers.verify).toHaveBeenCalledWith(
      "run-42",
      ["npm run typecheck", "npm test"],
      false,
    );

    const findingRes = await fetch(`${grant.url}/v1/finding/add`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        severity: "high",
        title: "Race condition",
        file: "src/app.ts",
        line: 88,
        evidence: "Observed duplicate write under parallel test",
        reproduced: true,
      }),
    });
    expect(findingRes.status).toBe(200);
    expect(handlers.addFinding).toHaveBeenCalledWith("run-42", {
      severity: "high",
      title: "Race condition",
      file: "src/app.ts",
      line: 88,
      evidence: "Observed duplicate write under parallel test",
      reproduced: true,
    });

    const browserOpen = await fetch(`${grant.url}/v1/browser`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "open", url: "http://127.0.0.1:5173/dashboard" }),
    });
    expect(browserOpen.status).toBe(200);
    expect(handlers.browser).toHaveBeenCalledWith("run-42", {
      action: "open",
      url: "http://127.0.0.1:5173/dashboard",
    });

    const browserInspect = await fetch(`${grant.url}/v1/browser`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "inspect" }),
    });
    expect(browserInspect.status).toBe(200);
    expect(handlers.browser).toHaveBeenCalledWith("run-42", { action: "inspect" });
  });

  it("validates malformed payloads, unknown routes, wrong methods, and handler errors", async () => {
    const handlers = createMockHandlers();
    handlers.waitWorker.mockRejectedValueOnce(new ControlHttpError(408, "Worker timed out."));
    handlers.status.mockRejectedValueOnce(new Error("Database offline"));
    const { server } = await startServer(handlers);
    const grant = server.issueGrant("run-err");
    const headers = {
      authorization: `Bearer ${grant.token}`,
      "content-type": "application/json",
    };

    // 404 unknown route
    expect((await fetch(`${grant.url}/v1/nope`, { headers })).status).toBe(404);
    // 405 wrong method
    expect((await fetch(`${grant.url}/v1/status`, { method: "POST", headers })).status).toBe(405);
    expect((await fetch(`${grant.url}/v1/ask`, { method: "GET", headers })).status).toBe(405);
    // 400 invalid JSON
    expect(
      (await fetch(`${grant.url}/v1/ask`, { method: "POST", headers, body: "{bad" })).status,
    ).toBe(400);
    // 400 invalid severity / line
    expect(
      (
        await fetch(`${grant.url}/v1/finding/add`, {
          method: "POST",
          headers,
          body: JSON.stringify({ severity: "critical", title: "x", evidence: "y" }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${grant.url}/v1/finding/add`, {
          method: "POST",
          headers,
          body: JSON.stringify({ severity: "low", title: "x", evidence: "y", line: 0 }),
        })
      ).status,
    ).toBe(400);
    // 400 browser open with unsafe protocol or missing url
    expect(
      (
        await fetch(`${grant.url}/v1/browser`, {
          method: "POST",
          headers,
          body: JSON.stringify({ action: "open", url: "javascript:alert(1)" }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${grant.url}/v1/browser`, {
          method: "POST",
          headers,
          body: JSON.stringify({ action: "open" }),
        })
      ).status,
    ).toBe(400);

    // 408 from ControlHttpError
    const timeoutRes = await fetch(`${grant.url}/v1/worker/wait`, {
      method: "POST",
      headers,
      body: JSON.stringify({ workerId: "wrk-1" }),
    });
    expect(timeoutRes.status).toBe(408);
    expect(await timeoutRes.json()).toEqual({ ok: false, error: "Worker timed out." });

    // 500 from generic Error
    const internalRes = await fetch(`${grant.url}/v1/status`, { headers });
    expect(internalRes.status).toBe(500);
    expect(await internalRes.json()).toEqual({ ok: false, error: "Database offline" });
  });

  it("builds safe SSH reverse-tunnel argv arrays and Agent CLI env maps", async () => {
    const autoTunnel = sshReverseTunnelArgs(54321);
    expect(autoTunnel.remotePort).toBeGreaterThanOrEqual(30_000);
    expect(autoTunnel.remotePort).toBeLessThan(60_000);
    expect(autoTunnel.args).toEqual([
      "-R",
      `127.0.0.1:${autoTunnel.remotePort}:127.0.0.1:54321`,
      "-o",
      "ExitOnForwardFailure=yes",
    ]);

    const explicitTunnel = sshReverseTunnelArgs(54321, 41234);
    expect(explicitTunnel).toEqual({
      remotePort: 41234,
      args: ["-R", "127.0.0.1:41234:127.0.0.1:54321", "-o", "ExitOnForwardFailure=yes"],
    });

    expect(() => sshReverseTunnelArgs(0)).toThrow(RangeError);
    expect(() => sshReverseTunnelArgs(8080, 70_000)).toThrow(RangeError);

    const { server } = await startServer();
    const grant = server.issueGrant("run-ssh", 0, false);

    expect(agentCliEnv(grant, "/opt/moshi/bin/moshi")).toEqual({
      MOSHI_API_URL: grant.url,
      MOSHI_RUN_TOKEN: grant.token,
      MOSHI_RUN_ID: "run-ssh",
      MOSHI_CLI_COMMAND: "/opt/moshi/bin/moshi",
    });

    expect(agentCliEnv(grant, "/opt/moshi/bin/moshi", 41234)).toEqual({
      MOSHI_API_URL: "http://127.0.0.1:41234",
      MOSHI_RUN_TOKEN: grant.token,
      MOSHI_RUN_ID: "run-ssh",
      MOSHI_CLI_COMMAND: "/opt/moshi/bin/moshi",
    });
  });

  it("enforces hard-floor and read-only policy checks on POST /v1/verify", async () => {
    const { server, handlers } = await startServer();
    const rwGrant = server.issueGrant("run-rw", 0, false);
    const roGrant = server.issueGrant("run-ro", 0, true);

    // Hard-floor command blocked with 403 even on writable grant.
    const hardFloorPush = await fetch(`${rwGrant.url}/v1/verify`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rwGrant.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ commands: ["npm test", "git push origin main"] }),
    });
    expect(hardFloorPush.status).toBe(403);
    expect(await hardFloorPush.json()).toMatchObject({ ok: false });
    expect(handlers.verify).not.toHaveBeenCalled();

    const hardFloorGlab = await fetch(`${rwGrant.url}/v1/verify`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rwGrant.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ commands: ["glab mr merge 42"] }),
    });
    expect(hardFloorGlab.status).toBe(403);
    expect(handlers.verify).not.toHaveBeenCalled();

    // Read-only grant blocks mutating custom commands with 403.
    const roMutating = await fetch(`${roGrant.url}/v1/verify`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${roGrant.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ commands: ["rm -rf dist"] }),
    });
    expect(roMutating.status).toBe(403);
    expect(handlers.verify).not.toHaveBeenCalled();

    // Read-only grant allows read-only custom commands and forwards readOnly=true.
    const roSafe = await fetch(`${roGrant.url}/v1/verify`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${roGrant.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ commands: ["git status"] }),
    });
    expect(roSafe.status).toBe(200);
    expect(handlers.verify).toHaveBeenCalledWith("run-ro", ["git status"], true);

    // Omitting commands on a read-only grant still forwards readOnly=true to the handler.
    const roDefault = await fetch(`${roGrant.url}/v1/verify`, {
      method: "POST",
      headers: { authorization: `Bearer ${roGrant.token}` },
    });
    expect(roDefault.status).toBe(200);
    expect(handlers.verify).toHaveBeenCalledWith("run-ro", undefined, true);
  });

  it("supports per-worker independent grants with revokeWorker and revokeGrant", async () => {
    const { server } = await startServer();
    const parentGrant = server.issueGrant("run-parent", 0, false);
    const worker1Grant = server.issueGrant("run-parent", 1, true, "wrk-1");
    const worker2Grant = server.issueGrant("run-parent", 1, false, "wrk-2");

    expect(parentGrant.workerId).toBeUndefined();
    expect(worker1Grant.workerId).toBe("wrk-1");
    expect(worker1Grant.readOnly).toBe(true);
    expect(worker2Grant.workerId).toBe("wrk-2");
    expect(server.activeGrantCount("run-parent")).toBe(3);

    // Revoking wrk-1 invalidates only wrk-1, keeping parent and wrk-2 active.
    server.revokeWorker("wrk-1");
    expect(server.activeGrantCount("run-parent")).toBe(2);
    expect(
      (
        await fetch(`${worker1Grant.url}/v1/status`, {
          headers: { authorization: `Bearer ${worker1Grant.token}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${parentGrant.url}/v1/status`, {
          headers: { authorization: `Bearer ${parentGrant.token}` },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${worker2Grant.url}/v1/status`, {
          headers: { authorization: `Bearer ${worker2Grant.token}` },
        })
      ).status,
    ).toBe(200);

    // revokeGrant(token) invalidates only that token.
    server.revokeGrant(worker2Grant.token);
    expect(server.activeGrantCount("run-parent")).toBe(1);
    expect(
      (
        await fetch(`${worker2Grant.url}/v1/status`, {
          headers: { authorization: `Bearer ${worker2Grant.token}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${parentGrant.url}/v1/status`, {
          headers: { authorization: `Bearer ${parentGrant.token}` },
        })
      ).status,
    ).toBe(200);
  });
});
