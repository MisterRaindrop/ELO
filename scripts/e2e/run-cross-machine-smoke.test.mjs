import { execFile } from "node:child_process";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import { formatSummary, parseArguments } from "./run-cross-machine-smoke.mjs";

const cli = fileURLToPath(new URL("./run-cross-machine-smoke.mjs", import.meta.url));
const exec = promisify(execFile);
const code = "--" + "a".repeat(41);
const token = "smoke-paired-bearer";

describe("CLI arguments", () => {
  it("parses a pairing code or bearer for a direct HTTP origin", () => {
    expect(parseArguments(["--base-url", "http://127.0.0.1:17420/", "--pair-code", "123456", "--json"]))
      .toEqual({ baseUrl: "http://127.0.0.1:17420", pairCode: "123456", token: undefined, json: true });
    expect(parseArguments(["--base-url=https://gateway.example", "--token", "owner"])).toMatchObject({
      baseUrl: "https://gateway.example", token: "owner", json: false,
    });
    expect(parseArguments(["--base-url", "http://localhost", "--token", "-" + "b".repeat(42)]).token)
      .toBe("-" + "b".repeat(42));
  });

  it("expands the local key path and preserves the remote home path", () => {
    expect(parseArguments(["--ssh", "tester@host", "--ssh-key", "~/.ssh/key", "--remote-dir", "~/test tree"]))
      .toEqual({ ssh: "tester@host", sshKey: join(homedir(), ".ssh", "key"), remoteDir: "~/test tree", json: false });
  });

  it.each([
    [],
    ["--base-url", "http://localhost", "--ssh", "tester@host"],
    ["--base-url", "http://localhost"],
    ["--base-url", "http://localhost", "--pair-code", "code", "--token", "bearer"],
    ["--base-url", "http://localhost/app", "--token", "bearer"],
    ["--base-url", "http://user:pass@localhost", "--token", "bearer"],
    ["--base-url", "ftp://localhost", "--token", "bearer"],
    ["--base-url", "http://localhost", "--token", "first", "--token", "again"],
    ["--base-url", "http://localhost", "--token"],
    ["--base-url", "http://localhost", "--token", "bearer", "--unknown"],
    ["--ssh", "tester@host", "--remote-dir", "~/test", "--token", "bearer"],
    ["--ssh", "tester@host"],
  ])("rejects invalid arguments %j", (...args) => {
    expect(() => parseArguments(args)).toThrow();
  });

  it("allows help without target credentials", () => {
    expect(parseArguments(["-h"])).toEqual({ help: true, json: false });
  });
});

it("formats summaries for humans and machines", () => {
  const summary = { ok: false, checks: [
    { name: "Root", ok: true },
    { name: "Auth", ok: false, detail: "Expected HTTP 401, received 200" },
  ] };
  expect(formatSummary(summary)).toBe(
    "PASS Root\nFAIL Auth (Expected HTTP 401, received 200)\n1/2 checks passed",
  );
  expect(JSON.parse(formatSummary(summary, true))).toEqual(summary);
});

async function jsonBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
}

async function withMockGateway(run, { badRestore = false, preauthorized = false } = {}) {
  const state = { pairAttempts: 0, commands: [], requestIds: new Set(), guards: [], directory: undefined };
  let checkpoint;
  let safetyBackup;
  let paired = preauthorized;
  const server = createServer(async (request, response) => {
    const json = (status, body) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    };
    try {
      const { method, url, headers } = request;
      if (method === "GET" && ["/", "/guest/smoke-fallback"].includes(url)) {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        response.end("<!doctype html><title>Web Remote</title>");
        return;
      }
      if (url === "/v1/pair" && method === "POST") {
        const input = await jsonBody(request);
        state.pairAttempts++;
        expect(input).toEqual({ code, name: "Cross-machine smoke" });
        if (paired) return json(401, { error: "used" });
        paired = true;
        return json(200, { token });
      }
      if (!paired || headers.authorization !== "Bearer " + token) {
        state.guards.push(url);
        return json(401, { error: "unauthorized" });
      }
      if (url === "/v1/guest/links" && method === "GET") return json(200, []);
      if (url !== "/v1/command" || method !== "POST") return json(404, {});
      const { command, input, requestId } = await jsonBody(request);
      expect(typeof requestId).toBe("string");
      expect(state.requestIds.has(requestId)).toBe(false);
      state.requestIds.add(requestId);
      state.commands.push(command);
      if (command === "mobile:server-info") return json(200, { result: { mode: "elo-core-serve" } });
      if (command === "mobile:checkpoint-create") {
        expect(input.hostId).toBe("local");
        expect(input.sessionId).toMatch(/^smoke-/u);
        state.directory = input.directory;
        expect(await readFile(join(input.directory, "app.txt"), "utf8")).toBe("original\n");
        expect(await readFile(join(input.directory, ".gitignore"), "utf8")).toBe("*.log\n");
        expect((await stat(join(input.directory, ".git"))).isDirectory()).toBe(true);
        checkpoint = { id: "original", treeHash: "first-tree", ...input };
        return json(200, { result: { checkpoint } });
      }
      if (command === "mobile:checkpoint-list") {
        expect(input).toMatchObject({ directory: checkpoint.directory, sessionId: checkpoint.sessionId });
        return json(200, { result: { checkpoints: safetyBackup ? [safetyBackup, checkpoint] : [checkpoint] } });
      }
      expect(input).toEqual({ checkpointId: checkpoint.id });
      const dir = checkpoint.directory;
      if (command === "mobile:checkpoint-diff") {
        expect(await readFile(join(dir, "app.txt"), "utf8")).toBe("changed\n");
        expect(await readFile(join(dir, "agent-temp.txt"), "utf8")).toBe("agent output\n");
        expect(await readFile(join(dir, "debug.log"), "utf8")).toBe("keep this log\n");
        return json(200, { result: { filesChanged: 2, diff: "-original\n+changed\nagent-temp.txt\n+agent output\n" } });
      }
      if (command === "mobile:checkpoint-restore") {
        safetyBackup = { ...checkpoint, id: "safety", treeHash: "second-tree" };
        await writeFile(join(dir, "app.txt"), "original\n");
        await rm(join(dir, "agent-temp.txt"));
        if (badRestore) await writeFile(join(dir, "debug.log"), "wrong\n");
        return json(200, { result: { restored: checkpoint, safetyBackup } });
      }
      return json(400, {});
    } catch (error) {
      state.error = error;
      return json(500, { error: "unexpected mock request" });
    }
  });

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    await run("http://127.0.0.1:" + server.address().port, state);
    if (state.error) throw state.error;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const runCli = (baseUrl, ...auth) => exec(process.execPath, [
  cli, "--base-url", baseUrl, ...auth, "--json",
], { timeout: 4_000 });

it("runs all direct HTTP checks, pairs once and cleans up its Git fixture", async () => {
  await withMockGateway(async (baseUrl, state) => {
    const { stdout } = await runCli(baseUrl, "--pair-code", code);
    const summary = JSON.parse(stdout);
    expect(summary.ok).toBe(true);
    expect(summary.checks).toContainEqual({ name: "Pairing code single use", ok: true });
    expect(summary.checks.at(-1)).toEqual({ name: "Fixture cleanup", ok: true });
    expect(stdout).not.toContain(token);
    expect(stdout).not.toContain(code);
    expect(state.guards).toEqual(["/v1/guest/links", "/v1/command"]);
    expect(state.pairAttempts).toBe(2);
    expect(state.commands).toEqual([
      "mobile:server-info", "mobile:checkpoint-create", "mobile:checkpoint-list",
      "mobile:checkpoint-diff", "mobile:checkpoint-restore", "mobile:checkpoint-list",
    ]);
    await expect(stat(state.directory)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it("reports a failed filesystem check and exits nonzero using a supplied bearer", async () => {
  await withMockGateway(async (baseUrl, state) => {
    const failure = await runCli(baseUrl, "--token", token).catch((error) => error);
    expect(failure.code).toBe(1);
    const summary = JSON.parse(failure.stdout);
    expect(summary.ok).toBe(false);
    expect(summary.checks).toContainEqual({
      name: "Checkpoint restore and safety backup", ok: false, detail: "debug.log contents changed",
    });
    expect(summary.checks.at(-1)).toEqual({ name: "Fixture cleanup", ok: true });
    expect(state.pairAttempts).toBe(0);
    await expect(stat(state.directory)).rejects.toMatchObject({ code: "ENOENT" });
  }, { badRestore: true, preauthorized: true });
});
