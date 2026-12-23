import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";
import { buildSafeDiagnostic, runAgentCliUpdaterProcess } from "./updater-runner";

vi.mock("../login-environment", () => ({
  loginEnvironment: async () => ({ ...process.env, PATH: "/test-login/bin:" + process.env.PATH }),
}));

const host: HostRecord = {
  id: "host", displayName: "Host", username: "dev", address: "test", sshPort: 22,
  authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
};

const node = (script: string): string[] => [process.execPath, "-e", script];
const isPosix = process.platform !== "win32";
const hasPython = isPosix && spawnSync("python3", ["-I", "-B", "-c", "pass"]).status === 0;

function loopback(fallback = false, envOverride?: NodeJS.ProcessEnv): RemoteProcessSpawner {
  return {
    async spawnStream(_host, argv) {
      const command = fallback ? ["sh", "-c", argv[6], argv[3], ...argv.slice(7)] : argv;
      const baseEnv = envOverride ?? { ...process.env, MOSHI_READING_LOGIN_ENV: "1" };
      const env = fallback ? { ...baseEnv, PATH: `${argv[4]}:${baseEnv.PATH ?? ""}` } : baseEnv;
      return spawn(command[0], command.slice(1), { stdio: ["pipe", "pipe", "pipe"], env });
    },
  };
}

function cleanProxyEnv(extra: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "http_proxy", "https_proxy", "all_proxy", "no_proxy",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
    "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE",
    "CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR",
    "CODEX_HOME", "NPM_CONFIG_REGISTRY", "npm_config_registry",
    "MOSHI_READING_LOGIN_ENV",
  ]) {
    delete env[key];
  }
  return { ...env, ...extra };
}

function remote(script: string, options: Partial<Parameters<typeof runAgentCliUpdaterProcess>[0]> = {}) {
  return runAgentCliUpdaterProcess({ host, isLocal: false, argv: node(script), remoteSpawner: loopback(), ...options });
}

describe("safe updater diagnostics", () => {
  it("filters assignment and askpass lines before clipping, and redacts complete credential tokens", () => {
    const output = [
      "notice sk-proj-abcdefghijklmnopqrstu",
      "Authorization: Basic abcdef",
      "prefix CUSTOM_KEY=unrecognized-value",
      "SSH_ASKPASS /tmp/private",
      "NPM_TOKEN=credential",
      "a".repeat(280) + " token: visible-prefix " + "s".repeat(70_000),
      ...Array.from({ length: 65 }, (_, i) => `meaningful line ${i}`),
      "permission denied " + "x".repeat(1_000),
      "",
    ].join("\n");
    const safe = buildSafeDiagnostic({ output, command: "CUSTOM_PASSWORD=hunter2 install" });
    expect(safe.category).toBe("permission-denied");
    expect(safe.lines).toHaveLength(60);
    expect(safe.lines.at(-1)).toHaveLength(300);
    expect(safe.command).toBeUndefined();
    expect(JSON.stringify(safe)).not.toMatch(/unrecognized|credential|visible-prefix|ASKPASS|hunter2/u);
    expect(buildSafeDiagnostic({ output: "Found sk-proj-abcdefghijklmnopqrstu\n" }).lines)
      .toEqual(["Found [credential omitted]"]);
  });

  it("suppresses private key blocks and handles ANSI, last unterminated lines and network errors", () => {
    const begin = ["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" ");
    const end = ["-----END", "OPENSSH PRIVATE KEY-----"].join(" ");
    expect(buildSafeDiagnostic({
      output: `${begin}\nPRIVATE-MATERIAL\n${end}\n` +
        "\x1b[31mAPI_TOKEN=wrapped\x1b[0m\ngetaddrinfo ENOTFOUND example.test",
    })).toMatchObject({ category: "network", lines: ["getaddrinfo ENOTFOUND example.test"] });
    expect(buildSafeDiagnostic({
      output: "TelemetrySafeError: Failed to fetch version from https://downloads.claude.ai/claude-code-releases/latest after 3 attempt(s):\n",
    })).toMatchObject({ category: "network" });
    expect(buildSafeDiagnostic({
      output: "curl: (28) Connection timed out after 10002 milliseconds\n",
    })).toMatchObject({ category: "network" });
  });
});

describe.skipIf(!isPosix)("local updater", () => {
  it("runs with the login PATH, fallback directories, user home and closed installer stdin", async () => {
    const result = await runAgentCliUpdaterProcess({
      host, isLocal: true,
      argv: node("const fs = require('node:fs'); console.log(process.cwd()); console.log(process.env.PATH); console.log(fs.readFileSync(0).length);"),
    });
    expect(result.ok).toBe(true);
    expect(result.output).toContain(homedir());
    expect(result.output).toContain("/test-login/bin");
    expect(result.output).toContain("/opt/homebrew/bin");
    expect(result.output.trimEnd().endsWith("\n0")).toBe(true);
  });

  it("signals the main process and grandchild on idle timeout and escalates when they ignore TERM", async () => {
    const grandchild = "process.on('SIGTERM', () => console.log('grandchild TERM')); setInterval(() => {}, 100); console.log('ready');";
    const script = `
      require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'inherit' });
      process.on('SIGTERM', () => console.log('main TERM'));
      setInterval(() => {}, 100);
    `;
    const started = Date.now();
    const result = await runAgentCliUpdaterProcess({ host, isLocal: true, argv: node(script), idleMs: 450 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(2_000);
    expect(result.diagnostic).toMatchObject({
      category: "timeout-idle",
      lines: expect.arrayContaining(["main TERM", "grandchild TERM"]),
    });
  });

  it("aborts without exposing a secret split across chunks or an interleaved stderr line", async () => {
    const controller = new AbortController();
    const cancel = setTimeout(() => controller.abort(), 400);
    const result = await runAgentCliUpdaterProcess({
      host, isLocal: true, signal: controller.signal,
      argv: node(`
        process.stdout.write('API_');
        process.stderr.write('independent output\\n');
        setTimeout(() => process.stdout.write('TOKEN=hidden-value\\n'), 50);
        setInterval(() => {}, 100);
      `),
      idleMs: 2_000,
    });
    clearTimeout(cancel);
    expect(result.diagnostic).toMatchObject({ category: "command-failed", lines: ["independent output"] });
  });
});

describe.skipIf(!hasPython)("remote Python supervisor through the stream API", () => {
  it("keeps its control stdin separate from the updater and only trusts supervisor stderr receipts", async () => {
    const result = await remote(`
      console.log(require('node:fs').readFileSync(0).length);
      console.log('__MOSHI_CLI_UPDATE_RESULT__ {"exitCode":91}');
    `);
    expect(result).toMatchObject({ ok: true, exitCode: 0, disconnected: false });
    expect(result.output).toContain("0\n");
  });

  it("returns unknown transport state when SSH closes with no authenticated receipt", async () => {
    const remoteSpawner: RemoteProcessSpawner = {
      async spawnStream() {
        return spawn(process.execPath, ["-e", `console.error('__MOSHI_CLI_UPDATE_RESULT__ {"exitCode":0,"nonce":"wrong"}')`], {
          stdio: ["pipe", "pipe", "pipe"],
        });
      },
    };
    const result = await remote("throw new Error('must not run')", { remoteSpawner });
    expect(result).toMatchObject({ ok: false, disconnected: true, diagnostic: { category: "disconnected", lines: [] } });
  });

  it("keeps the target reserved through the remote lease after an armed SSH stream drops", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      let sshClosed!: () => void;
      const closed = new Promise<void>((resolve) => { sshClosed = resolve; });
      const remoteSpawner: RemoteProcessSpawner = {
        async spawnStream(_target, argv) {
          const stream = spawn(process.execPath, ["-e", `
            console.error('__MOSHI_CLI_UPDATE_READY__ ' + process.argv[1]);
            process.stdin.once('data', () => process.exit(255));
          `, argv[7]], { stdio: ["pipe", "pipe", "pipe"] });
          stream.once("close", sshClosed);
          return stream;
        },
      };
      let settled = false;
      const result = remote("", { remoteSpawner }).finally(() => { settled = true; });
      await closed;
      await vi.advanceTimersByTimeAsync(16_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toMatchObject({ disconnected: true, diagnostic: { category: "disconnected" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("expires the remote heartbeat lease even when SSH stdin stays open", async () => {
    const spawner = loopback();
    const remoteSpawner: RemoteProcessSpawner = {
      spawnStream(target, argv) {
        const shortenedLease = [...argv];
        shortenedLease[11] = "500";
        return spawner.spawnStream(target, shortenedLease);
      },
    };
    const result = await remote("setInterval(() => {}, 100)", { remoteSpawner });
    expect(result).toMatchObject({ disconnected: true, exitCode: -15 });
  });

  it("preserves separate stdout and stderr lines when sanitizing a remote failure", async () => {
    const result = await remote(`
      process.stdout.write('DEPLOY_');
      process.stderr.write('independent permission denied message\\n');
      setTimeout(() => {
        process.stdout.write('TOKEN=hide-this\\n');
        process.exitCode = 1;
      }, 50);
    `);
    expect(result.diagnostic).toMatchObject({
      category: "permission-denied", lines: ["independent permission denied message"],
    });
  });

  it("cancels through SSH control stdin and receives an explicit end receipt", async () => {
    const abort = new AbortController();
    const spawner = loopback();
    const remoteSpawner: RemoteProcessSpawner = {
      async spawnStream(target, argv) {
        const pipe = await spawner.spawnStream(target, argv);
        pipe.stdout.once("data", () => abort.abort());
        return pipe;
      },
    };
    const result = await remote("console.log('started'); setInterval(() => {}, 100)", { remoteSpawner, signal: abort.signal });
    expect(result).toMatchObject({ ok: false, disconnected: false, diagnostic: { category: "command-failed" } });
  });

  it("treats control EOF as disconnect and kills the installer before sending its receipt", async () => {
    const spawner = loopback();
    const remoteSpawner: RemoteProcessSpawner = {
      async spawnStream(target, argv) {
        const pipe = await spawner.spawnStream(target, argv);
        pipe.stdout.once("data", () => pipe.stdin.end());
        return pipe;
      },
    };
    const result = await remote("console.log('started'); setInterval(() => {}, 100)", { remoteSpawner });
    expect(result).toMatchObject({ ok: false, disconnected: true, exitCode: -15 });
  });

  it.each([
    ["timeout-idle", "setInterval(() => {}, 100)", { idleMs: 150 }],
    ["timeout-max", "setInterval(() => console.log('progress'), 25)", { idleMs: 1_000, maxMs: 300 }],
    ["timeout-after-exit", "require('node:child_process').spawn('/bin/sleep', ['30'], { stdio: 'ignore' }).unref()", { afterExitMs: 150 }],
  ] as const)("returns a structured %s receipt", async (category, script, limits) => {
    const result = await remote(script, limits);
    expect(result).toMatchObject({ ok: false, disconnected: false, diagnostic: { category } });
  });

  it("loads allowlisted proxy and TLS variables from the remote interactive login shell without leaking others or overriding inherited aliases", async () => {
    const dir = mkdtempSync(join(tmpdir(), "moshi-remote-env-"));
    try {
      const fakeBash = join(dir, "bash");
      writeFileSync(fakeBash, `#!/bin/sh
printf "Welcome MOTD banner without newline"
case "$1" in
  *-i*)
    export https_proxy="http://192.0.2.1:1080"
    export HTTPS_PROXY="http://192.0.2.1:1080"
    export http_proxy="http://192.0.2.1:1080"
    export NO_PROXY="localhost,127.0.0.1"
    export SSL_CERT_FILE="/etc/ssl/custom.pem="
    export UNRELATED_SECRET="should-not-pass"
    ;;
esac
exec /bin/sh -c "$2"
`, { mode: 0o755 });
      const env = cleanProxyEnv({ SHELL: fakeBash, HTTP_PROXY: "http://existing-wins:8080" });
      const result = await remote(
        "console.log('ENV_JSON=' + JSON.stringify({ https: process.env.https_proxy, httpsUpper: process.env.HTTPS_PROXY, http: process.env.http_proxy, httpUpper: process.env.HTTP_PROXY, noProxy: process.env.NO_PROXY, cert: process.env.SSL_CERT_FILE, secret: process.env.UNRELATED_SECRET }))",
        { remoteSpawner: loopback(false, env) },
      );
      expect(result.ok).toBe(true);
      const match = /^ENV_JSON=(.+)$/mu.exec(result.output);
      expect(match).not.toBeNull();
      expect(JSON.parse(match![1])).toEqual({
        https: "http://192.0.2.1:1080",
        httpsUpper: "http://192.0.2.1:1080",
        httpUpper: "http://existing-wins:8080",
        noProxy: "localhost,127.0.0.1",
        cert: "/etc/ssl/custom.pem=",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to non-interactive login shell when -ilc fails and still runs when shell env probe hangs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "moshi-remote-env-fallback-"));
    try {
      const fallbackBash = join(dir, "bash");
      writeFileSync(fallbackBash, `#!/bin/sh
case "$1" in
  *-i*) exit 1 ;;
esac
export https_proxy="http://login-only:1080"
exec /bin/sh -c "$2"
`, { mode: 0o755 });
      const fallbackResult = await remote(
        "console.log('PROXY=' + (process.env.https_proxy || ''))",
        { remoteSpawner: loopback(false, cleanProxyEnv({ SHELL: fallbackBash })) },
      );
      expect(fallbackResult.ok).toBe(true);
      expect(fallbackResult.output).toContain("PROXY=http://login-only:1080\n");

      const hangingDir = join(dir, "hang");
      mkdirSync(hangingDir, { recursive: true });
      const hangingBash = join(hangingDir, "bash");
      writeFileSync(hangingBash, "#!/bin/sh\nexec /bin/sleep 30\n", { mode: 0o755 });
      const spawner = loopback(false, cleanProxyEnv({ SHELL: hangingBash }));
      const fastLeaseSpawner: RemoteProcessSpawner = {
        spawnStream(target, argv) {
          const adjusted = [...argv];
          adjusted[11] = "1200";
          return spawner.spawnStream(target, adjusted);
        },
      };
      const hangResult = await remote("console.log('ran-after-timeout')", { remoteSpawner: fastLeaseSpawner });
      expect(hangResult.ok).toBe(true);
      expect(hangResult.output).toContain("ran-after-timeout\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!isPosix)("remote shell fallback through the stream API", () => {
  const remoteSpawner = loopback(true);

  it("returns the installer exit result and disconnects its control stdin", async () => {
    const result = await remote("console.log(require('node:fs').readFileSync(0).length)", { remoteSpawner });
    expect(result).toMatchObject({ ok: true, disconnected: false, exitCode: 0 });
    expect(result.output).toContain("0\n");
  });

  it("terminates quiet processes and reports idle timeout", async () => {
    const result = await remote("setInterval(() => {}, 100)", { remoteSpawner, idleMs: 250 });
    expect(result).toMatchObject({ ok: false, disconnected: false, diagnostic: { category: "timeout-idle" } });
  });

  it("loads allowlisted proxy and TLS variables in POSIX fallback across banners, trailing =, alias precedence, -lc retry, and fish", async () => {
    const dir = mkdtempSync(join(tmpdir(), "moshi-shell-env-"));
    try {
      const fakeBash = join(dir, "bash");
      writeFileSync(fakeBash, `#!/bin/sh
printf "Welcome without newline"
case "$1" in
  *-i*)
    export https_proxy="http://192.0.2.1:1080"
    export HTTPS_PROXY="http://192.0.2.1:1080"
    export http_proxy="http://192.0.2.1:1080"
    export SSL_CERT_FILE="/tmp/ca-bundle="
    export UNRELATED_SECRET="should-not-pass"
    ;;
esac
exec /bin/sh -c "$2"
`, { mode: 0o755 });
      const env = cleanProxyEnv({ SHELL: fakeBash, HTTP_PROXY: "http://existing-wins:8080" });
      const result = await remote(
        "console.log('ENV_JSON=' + JSON.stringify({ https: process.env.https_proxy, httpsUpper: process.env.HTTPS_PROXY, http: process.env.http_proxy, httpUpper: process.env.HTTP_PROXY, cert: process.env.SSL_CERT_FILE, secret: process.env.UNRELATED_SECRET }))",
        { remoteSpawner: loopback(true, env) },
      );
      expect(result.ok).toBe(true);
      const match = /^ENV_JSON=(.+)$/mu.exec(result.output);
      expect(match).not.toBeNull();
      expect(JSON.parse(match![1])).toEqual({
        https: "http://192.0.2.1:1080",
        httpsUpper: "http://192.0.2.1:1080",
        httpUpper: "http://existing-wins:8080",
        cert: "/tmp/ca-bundle=",
      });

      const retryDir = join(dir, "retry");
      mkdirSync(retryDir, { recursive: true });
      const retryBash = join(retryDir, "bash");
      writeFileSync(retryBash, `#!/bin/sh
case "$1" in
  *-i*) exit 1 ;;
esac
export https_proxy="http://posix-login-only:1080"
exec /bin/sh -c "$2"
`, { mode: 0o755 });
      const retryResult = await remote(
        "console.log('PROXY=' + (process.env.https_proxy || ''))",
        { remoteSpawner: loopback(true, cleanProxyEnv({ SHELL: retryBash })) },
      );
      expect(retryResult.ok).toBe(true);
      expect(retryResult.output).toContain("PROXY=http://posix-login-only:1080\n");

      const fishDir = join(dir, "fish-bin");
      mkdirSync(fishDir, { recursive: true });
      const fakeFish = join(fishDir, "fish");
      writeFileSync(fakeFish, `#!/bin/sh
case "$2" in
  *"for "*|*"eval "*) exit 2 ;;
esac
export https_proxy="http://fish-proxy:1080"
exec /bin/sh -c "$2"
`, { mode: 0o755 });
      const fishResult = await remote(
        "console.log('FISH_PROXY=' + (process.env.https_proxy || ''))",
        { remoteSpawner: loopback(true, cleanProxyEnv({ SHELL: fakeFish })) },
      );
      expect(fishResult.ok).toBe(true);
      expect(fishResult.output).toContain("FISH_PROXY=http://fish-proxy:1080\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("drops English natural-language password prompts and Chinese credential labels from safe diagnostics", () => {
    const diagnostic = buildSafeDiagnostic({
      output: [
        "Updating package...",
        "my password is supersecretvalue123",
        "服务器密码：Abc@123456",
        "令牌：ghp_1234567890abcdef1234567890",
        "Enter passphrase: my-passphrase-value",
        "npm ERR! code EACCES",
      ].join("\n"),
    });
    expect(diagnostic.category).toBe("permission-denied");
    expect(diagnostic.lines).toEqual(["Updating package...", "npm ERR! code EACCES"]);
  });

  it("passes probed extraPath safely into the remote supervisor and serializes matching lockKey runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "moshi-extra-path-"));
    try {
      const binDir = join(dir, "runtime bin with spaces");
      mkdirSync(binDir, { recursive: true });
      const helper = join(binDir, "moshi-test-helper");
      writeFileSync(helper, "#!/bin/sh\necho helper-ok\n", { mode: 0o755 });
      const launcher = join(dir, "fake-cli");
      writeFileSync(launcher, "#!/bin/sh\nmoshi-test-helper\n", { mode: 0o755 });

      const result = await runAgentCliUpdaterProcess({
        host,
        isLocal: false,
        argv: [launcher],
        extraPath: binDir,
        remoteSpawner,
      });
      expect(result.ok).toBe(true);
      expect(result.output).toContain("helper-ok");

      const lockLog = join(dir, "lock.log");
      const lockScript = `
        const fs = require("node:fs");
        fs.appendFileSync(${JSON.stringify(lockLog)}, "start\\n");
        setTimeout(() => { fs.appendFileSync(${JSON.stringify(lockLog)}, "end\\n"); }, 180);
      `;
      const lockKey = join(dir, "shared-target");
      const [first, second] = await Promise.all([
        remote(lockScript, { remoteSpawner, lockKey }),
        remote(lockScript, { remoteSpawner, lockKey }),
      ]);
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      expect(readFileSync(lockLog, "utf8").trim().split("\n")).toEqual(["start", "end", "start", "end"]);

      // Python supervisor and POSIX shell fallback must share the exact same lock path.
      if (hasPython) {
        const crossLog = join(dir, "cross-lock.log");
        const crossScript = `
          const fs = require("node:fs");
          fs.appendFileSync(${JSON.stringify(crossLog)}, "start\\n");
          setTimeout(() => { fs.appendFileSync(${JSON.stringify(crossLog)}, "end\\n"); }, 180);
        `;
        const crossKey = join(dir, "cross-target");
        const [py, sh] = await Promise.all([
          remote(crossScript, { remoteSpawner: loopback(false), lockKey: crossKey }),
          remote(crossScript, { remoteSpawner: loopback(true), lockKey: crossKey }),
        ]);
        expect(py.ok).toBe(true);
        expect(sh.ok).toBe(true);
        expect(readFileSync(crossLog, "utf8").trim().split("\n")).toEqual(["start", "end", "start", "end"]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
