import { EventEmitter } from "node:events";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AgyCloudStatusOptions, getAgyCloudStatus } from "./agy-cloud-status";
import type { CloudProbeResult } from "./cloud-launch";

const processMocks = vi.hoisted(() => ({ spawn: vi.fn(), execFile: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(), ...processMocks,
}));

const loginArgs = ["--settings", '{"modelProvider":""}', "login", "--status"];
const email = "private-user@example.com";

function fixture(login: CloudProbeResult = { code: 0 }) {
  const cli = { real: "/cellar/agy/1", mtimeMs: 1, size: 32 };
  const settings = { real: "/config/settings.json", mtimeMs: 1, size: 20 };
  const help = { code: 0, stdout: "--remote-agent\n--settings <json>" };
  const runCommand = vi.fn<NonNullable<AgyCloudStatusOptions["runCommand"]>>(async ({ args }) => {
    if (args.at(-1) === "--help") return help;
    if (args.at(-1) === "--status") return login;
    throw new Error("Unexpected probe command");
  });
  const readFile = vi.fn(async (_path: string) => '{"modelProvider":"gemini"}');
  const realpath = vi.fn(async (path: string) => path.endsWith("settings.json") ? settings.real : cli.real);
  const options: AgyCloudStatusOptions = {
    baseEnv: { PATH: "/bin", HOME: "/home/user" }, aiProxyEnv: {}, realpath, readFile, runCommand,
    stat: async (real) => real === cli.real ? cli : settings,
  };
  return { options, cli, settings, help, login, runCommand, readFile, realpath };
}

afterEach(() => vi.useRealTimers());

describe("AGY Cloud status", () => {
  it("overrides modelProvider and masks ADC on all probes, never reads either login stream or requests usage", async () => {
    const readOutput = vi.fn(() => email);
    const { options, runCommand, realpath } = fixture({
      code: 0,
      get stdout() { return readOutput(); },
      get stderr() { return readOutput(); },
    });
    const inputs: AgyCloudStatusOptions = {
      ...options,
      baseEnv: { ...options.baseEnv, MOSHI_DAEMON: "daemon", AGY_ADC_AUTH: "inherited" },
      aiProxyEnv: { HTTPS_PROXY: "proxy", HTTP_PROXY: "proxy" },
      saved: {
        commandOverride: "mise exec -- agy", extraArgs: "  --mode auto ",
        env: { AGY_ADC_AUTH: "saved", AGY_HOME: "/agy", HTTPS_PROXY: "manual", GEMINI_API_KEY: "private" },
      },
    };
    const status = await getAgyCloudStatus(inputs);
    expect(status).toMatchObject({
      cliInstalled: true, supportsRemoteAgentFlag: true, authKind: "google-account", modelProviderOverrideActive: true,
      remoteEligibility: "unknown", ignoredExtraArgs: true, ready: true,
    });
    expect(await getAgyCloudStatus(inputs)).toEqual(status);
    expect(JSON.stringify(status)).not.toContain(email);
    expect(JSON.stringify(status)).not.toContain("private");
    expect(readOutput).not.toHaveBeenCalled();
    expect(realpath).toHaveBeenCalledWith(join("/agy", "settings.json"));
    expect(runCommand.mock.calls.map(([{ args }]) => args)).toEqual([
      ["exec", "--", "agy", "--help"], ["exec", "--", "agy", ...loginArgs],
    ]);
    for (const [request] of runCommand.mock.calls) {
      expect(request.program).toBe("mise");
      expect(request.env).toMatchObject({
        MOSHI_DAEMON: "daemon", HTTP_PROXY: "proxy", HTTPS_PROXY: "manual",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true", GEMINI_API_KEY: "private",
      });
      expect(request.env).not.toHaveProperty("AGY_ADC_AUTH");
    }
    expect(runCommand.mock.calls[1][0]).toMatchObject({ timeoutMs: 15_000, stdio: "ignore" });
  });

  it("uses OS-level output discard in the production runner", async () => {
    const { options } = fixture();
    processMocks.execFile.mockImplementationOnce((_program, _args, _options, callback) => {
      callback(null, "--settings --remote-agent", "");
      return {};
    });
    processMocks.spawn.mockImplementationOnce(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("close", 0));
      return child;
    });
    const status = await getAgyCloudStatus({ ...options, runCommand: undefined });
    expect(status.authKind).toBe("google-account");
    expect(processMocks.execFile).toHaveBeenCalledTimes(1);
    expect(processMocks.spawn).toHaveBeenCalledExactlyOnceWith("agy", loginArgs, expect.objectContaining({
      stdio: "ignore", timeout: 15_000, killSignal: "SIGKILL",
    }));
  });

  it.each([
    [{ code: 0 }, "google-account"], [{ code: 1 }, "none"], [{ code: 2 }, "unknown"],
    [{ code: 127 }, "unknown"], [{ code: null }, "unknown"],
    [{ code: 0, timedOut: true }, "unknown"], [{ code: 1, timedOut: true }, "unknown"],
  ] as const)("uses only return code and timeout for %j", async (result, expected) => {
    const { options } = fixture({ ...result, stdout: email, stderr: "not logged in " + email });
    const status = await getAgyCloudStatus(options);
    expect(status).toMatchObject({
      authKind: expected, ready: expected === "google-account", remoteEligibility: "unknown", ignoredExtraArgs: false,
    });
    expect(JSON.stringify(status)).not.toContain(email);
  });

  it("never passes a runner's exception back to IPC", async () => {
    const { options, runCommand, help } = fixture();
    runCommand.mockResolvedValueOnce(help).mockRejectedValueOnce(new Error(email));
    const status = await getAgyCloudStatus(options);
    expect(status.authKind).toBe("unknown");
    expect(JSON.stringify(status)).not.toContain(email);
  });

  it("locates settings by home or explicit path and treats unreadable or malformed settings as advisory", async () => {
    const { options, readFile, realpath } = fixture();
    for (const raw of ["{}", '{"modelProvider":" "}', '{"modelProvider":false}', "malformed"]) {
      readFile.mockResolvedValueOnce(raw);
      expect(await getAgyCloudStatus(options)).toMatchObject({ modelProviderOverrideActive: false, ready: true });
    }
    expect(realpath).toHaveBeenCalledWith(join("/home/user", ".gemini", "antigravity-cli", "settings.json"));
    readFile.mockRejectedValueOnce(new Error("missing"));
    const status = await getAgyCloudStatus({ ...options, settingsPath: "/specific/settings.json" });
    expect(realpath).toHaveBeenCalledWith("/specific/settings.json");
    expect(status).toMatchObject({ ready: true, modelProviderOverrideActive: false });
  });

  it.each(["--remote-agent", "--settings", "--remote-agent-x --settings", "--remote-agent --settings-file"])(
    "requires both exact flags before probing login for %s", async (stdout) => {
      const { options, help, runCommand } = fixture();
      help.stdout = stdout;
      expect(await getAgyCloudStatus(options)).toMatchObject({
        ready: false, supportsRemoteAgentFlag: false, cliInstalled: true, authKind: "unknown",
      });
      expect(runCommand).toHaveBeenCalledOnce();
    },
  );

  it("rejects unsafe command overrides before probing, and degrades a missing binary gracefully", async () => {
    const { options, runCommand, realpath } = fixture();
    const invalid = await getAgyCloudStatus({ ...options, saved: { commandOverride: "agy --mode auto" } });
    expect(invalid.ready).toBe(false);
    expect(invalid.commandOverrideError).toContain("设置 › Agent 启动");
    expect(realpath).not.toHaveBeenCalled();
    realpath.mockRejectedValue(new Error("missing"));
    expect(await getAgyCloudStatus(options)).toMatchObject({ cliInstalled: false, authKind: "unknown", ready: false });
    expect(runCommand).not.toHaveBeenCalled();
  });

  it("caches login for 60 seconds and refreshes on settings or CLI identity changes", async () => {
    vi.useFakeTimers();
    const { options, settings, cli, login, runCommand, help } = fixture();
    runCommand.mockResolvedValueOnce(help).mockImplementationOnce(async () => {
      vi.advanceTimersByTime(12_000);
      return login;
    });
    const probe = async () => (await getAgyCloudStatus(options)).authKind;
    expect(await Promise.all([probe(), probe()])).toEqual(["google-account", "google-account"]);
    login.code = 1;
    vi.advanceTimersByTime(59_999);
    expect(await probe()).toBe("google-account");
    expect(runCommand).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(await probe()).toBe("none");
    for (const file of [settings, cli]) {
      file.mtimeMs++;
      await probe();
      file.size++;
      await probe();
      file.real += "-replacement";
      await probe();
    }
    const calls = runCommand.mock.calls.map(([{ args }]) => args.at(-1));
    expect(calls.filter((arg) => arg === "--help")).toHaveLength(4);
    expect(calls.filter((arg) => arg === "--status")).toHaveLength(8);
  });
});
