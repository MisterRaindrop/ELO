import { describe, expect, it, vi } from "vitest";
import type { CloudProbeResult } from "./cloud-launch";
import { type CodexCloudStatusOptions, getCodexCloudStatus, invalidateCodexCloudAuthCache } from "./codex-cloud-status";

function fixture(login: CloudProbeResult = { code: 0, stderr: "Logged in using ChatGPT\n" }) {
  const cli = { real: "/cellar/codex/1", size: 100, mtimeMs: 1 };
  const help = { code: 0, stdout: "Usage: codex [--cloud] [--env <ENV_ID>]" };
  const runCommand = vi.fn<NonNullable<CodexCloudStatusOptions["runCommand"]>>(async ({ args }) => {
    if (args.at(-1) === "--help") return help;
    if (args.at(-1) === "--version") return { code: 0, stdout: "codex-cli 0.180.0\n" };
    if (args.slice(-2).join(" ") === "login status") return login;
    throw new Error("Unexpected probe command");
  });
  const options: CodexCloudStatusOptions = {
    baseEnv: { PATH: "/bin" }, aiProxyEnv: {},
    realpath: async () => cli.real, stat: async () => cli, runCommand,
  };
  return { options, cli, help, runCommand, login };
}

describe("Codex Cloud status", () => {
  it("uses the same wrapper, selected account and proxy layers as launch without leaking login output", async () => {
    const { options, runCommand } = fixture({ code: 0, stdout: "private diagnostics", stderr: "Logged in using ChatGPT" });
    const status = await getCodexCloudStatus({
      ...options,
      activeAccountId: "work", activeAccountLabel: "Work",
      baseEnv: { PATH: "/bin", CODEX_ACCESS_TOKEN: "private token", MOSHI_PANE: "pane", DROP: "inherited" },
      accountEnv: { CODEX_HOME: "/private/account", HTTPS_PROXY: "account" }, accountUnset: ["DROP"],
      aiProxyEnv: { HTTP_PROXY: "proxy", HTTPS_PROXY: "proxy" },
      saved: {
        commandOverride: "mise exec -- codex", extraArgs: " --sandbox workspace-write ",
        env: { CODEX_ACCESS_TOKEN: "private saved token", HTTPS_PROXY: "manual" },
      },
    });
    expect(status).toMatchObject({
      ready: true, cliInstalled: true, cliVersion: "0.180.0", supportsCloudFlag: true, authKind: "chatgpt",
      activeAccountId: "work", activeAccountLabel: "Work", ignoredExtraArgs: true, customBaseUrlWarning: false,
    });
    expect(JSON.stringify(status)).not.toContain("private");
    expect(runCommand.mock.calls.map(([request]) => request.args)).toEqual([
      ["exec", "--", "codex", "--help"], ["exec", "--", "codex", "--version"], ["exec", "--", "codex", "login", "status"],
    ]);
    for (const [request] of runCommand.mock.calls) {
      expect(request.program).toBe("mise");
      expect(request.env).toEqual({
        PATH: "/bin", MOSHI_PANE: "pane", CODEX_HOME: "/private/account", HTTP_PROXY: "proxy", HTTPS_PROXY: "manual",
      });
    }
    expect(runCommand.mock.calls.at(-1)?.[0]).toMatchObject({ timeoutMs: 8_000, stdio: "pipe" });
  });

  it.each([
    [{ code: 0, stdout: "logged IN using chatgpt" }, "chatgpt"],
    [{ code: 0, stderr: "API key configured - private\nAuthentication is checked later" }, "api_key"],
    [{ code: 0, stdout: "API key configured" }, "api_key"],
    [{ code: 0, stderr: "Not logged in" }, "none"],
    [{ code: 1, stderr: "" }, "none"],
    [{ code: 9, stdout: "Logged in using ChatGPT" }, "none"],
    [{ code: 0, stdout: "unrecognized private auth" }, "unknown"],
    [{ code: null }, "unknown"],
    [{ code: 1, timedOut: true, stderr: "Not logged in" }, "unknown"],
  ] as const)("classifies %j as %s", async (login, expected) => {
    const { options } = fixture(login);
    const status = await getCodexCloudStatus(options);
    expect(status).toMatchObject({ authKind: expected, ready: expected === "chatgpt", ignoredExtraArgs: false });
    expect(JSON.stringify(status)).not.toContain("private");
  });

  it("returns an advisory unknown for runner failures without exposing errors", async () => {
    const { options, runCommand } = fixture();
    runCommand.mockImplementation(async ({ args }) => {
      if (args[0] === "--help") return { code: 0, stderr: "--cloud\n--env <ID>" };
      throw new Error("private output");
    });
    const status = await getCodexCloudStatus(options);
    expect(status).toMatchObject({ cliInstalled: true, supportsCloudFlag: true, authKind: "unknown", ready: false });
    expect(status.cliVersion).toBeUndefined();
    expect(JSON.stringify(status)).not.toContain("private");
  });

  it.each(["codex cloud", "--env", "--cloud --env-file", "--cloud-mode --env"])("requires both exact options in %s", async (stdout) => {
    const { help, options } = fixture();
    help.stdout = stdout;
    expect(await getCodexCloudStatus(options)).toMatchObject({
      cliInstalled: true, supportsCloudFlag: false, ready: false, authKind: "unknown",
    });
  });

  it("does not probe a malformed override or a missing executable", async () => {
    const { options, runCommand } = fixture();
    const status = await getCodexCloudStatus({ ...options, saved: { commandOverride: "codex --profile private" } });
    expect(status.ready).toBe(false);
    expect(status.commandOverrideError).toContain("Settings › Agent Launch");
    expect(JSON.stringify(status)).not.toContain("private");
    const missing = await getCodexCloudStatus({ ...options, realpath: async () => { throw new Error("missing"); } });
    expect(missing).toMatchObject({ cliInstalled: false, ready: false, authKind: "unknown" });
    expect(runCommand).not.toHaveBeenCalled();
  });

  it.each([
    ["https://api.openai.com/v1", false], ["https://ChatGPT.com:443", false],
    ["http://api.openai.com", true], ["https://api.openai.com.other.example", true],
    ["https://chatgpt.com@other.example", true], ["blob:https://chatgpt.com/id", true],
    ["https://private.example", true], ["invalid", true],
  ] as const)("checks the effective base URL %s by origin", async (url, warning) => {
    const { options } = fixture();
    options.baseEnv = { PATH: "/bin", OPENAI_BASE_URL: url };
    expect((await getCodexCloudStatus(options)).customBaseUrlWarning).toBe(warning);
    options.saved = { env: { OPENAI_BASE_URL: "https://api.openai.com/v1" } };
    expect((await getCodexCloudStatus(options)).customBaseUrlWarning).toBe(false);
    options.saved = { env: { OPENAI_BASE_URL: "https://custom.example" } };
    expect((await getCodexCloudStatus(options)).customBaseUrlWarning).toBe(true);
  });

  it("shares concurrent results and refreshes capabilities on path, mtime, size or wrapper changes", async () => {
    const { cli, runCommand, options, help } = fixture();
    const probe = () => getCodexCloudStatus(options);
    await Promise.all([probe(), probe()]);
    expect(runCommand).toHaveBeenCalledTimes(3);
    cli.real = "/cellar/codex/2";
    await probe();
    cli.mtimeMs++;
    await probe();
    cli.size++;
    help.stdout = "old CLI";
    expect((await probe()).supportsCloudFlag).toBe(false);
    options.saved = { commandOverride: "/opt/other-alias" };
    help.stdout = "--cloud --env";
    expect((await probe()).supportsCloudFlag).toBe(true);
    options.saved = { commandOverride: "npx codex" };
    expect((await probe()).supportsCloudFlag).toBe(true);
    expect(runCommand.mock.calls.filter(([{ args }]) => args.at(-1) === "--help")).toHaveLength(6);
  });

  it("isolates accounts and environment changes and clears only login on account events", async () => {
    const { options, runCommand, login } = fixture();
    const probe = async () => (await getCodexCloudStatus(options)).authKind;
    options.activeAccountId = "one";
    expect(await probe()).toBe("chatgpt");
    login.stderr = "API key configured";
    expect(await probe()).toBe("chatgpt");
    options.activeAccountId = "two";
    expect(await probe()).toBe("api_key");
    login.stderr = "Not logged in";
    options.saved = { env: { CODEX_HOME: "/other" } };
    expect(await probe()).toBe("none");
    login.stderr = "Logged in using ChatGPT";
    invalidateCodexCloudAuthCache();
    expect(await probe()).toBe("chatgpt");
    expect(runCommand.mock.calls.map(([{ args }]) => args[0])).toEqual(["--help", "--version", "login", "login", "login", "login"]);
  });
});
