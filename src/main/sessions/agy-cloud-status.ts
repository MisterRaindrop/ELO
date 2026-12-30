import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgyCloudStatus } from "../../shared/cloud-sessions";
import {
  AGY_CLOUD_SETTINGS_ARGS, CloudProbeCache, type CloudProbeOptions, prepareCloudProbe,
  resolveAgyCloudLaunchEnv, resolveCloudExecutableWords,
} from "./cloud-launch";

export interface AgyCloudStatusOptions extends CloudProbeOptions {
  settingsPath?: string;
  readFile?: (path: string) => Promise<string>;
}

const authCache = new CloudProbeCache<AgyCloudStatus["authKind"]>(60_000);

function settingsFile(env: NodeJS.ProcessEnv): string {
  const gemini = env.GEMINI_CLI_HOME || env.GEMINI_CONFIG_DIR || join(env.HOME || homedir(), ".gemini");
  return join(env.AGY_HOME || env.ANTIGRAVITY_HOME || join(gemini, "antigravity-cli"), "settings.json");
}

async function hasModelProvider(path: string, read?: AgyCloudStatusOptions["readFile"]): Promise<boolean> {
  try {
    const settings = JSON.parse(await (read ? read(path) : readFile(path, "utf8")));
    return typeof settings?.modelProvider === "string" && Boolean(settings.modelProvider.trim());
  } catch {
    // The session override is unconditional, even if the local settings file is absent or unreadable.
    return false;
  }
}

export async function getAgyCloudStatus(options: AgyCloudStatusOptions = {}): Promise<AgyCloudStatus> {
  const { saved } = options;
  const status: AgyCloudStatus = {
    cliInstalled: false, supportsRemoteAgentFlag: false, authKind: "unknown", remoteEligibility: "unknown",
    ready: false, ignoredExtraArgs: Boolean(saved?.extraArgs?.trim()),
  };
  let words: string[];
  try {
    words = resolveCloudExecutableWords("agy", saved?.commandOverride);
  } catch (error) {
    const reason = (error as Error).message;
    return { ...status, commandOverrideError: reason, reason };
  }

  const launch = resolveAgyCloudLaunchEnv({
    savedEnv: saved?.env, aiProxyEnv: options.aiProxyEnv, stripMoshiHooks: false,
  });
  const probe = await prepareCloudProbe("agy", words, launch, options);
  if (!probe) return { ...status, reason: "未找到 AGY CLI / AGY CLI not found" };
  status.cliInstalled = true;
  const path = options.settingsPath ?? settingsFile(probe.env);
  const settings = await probe.fileIdentity(path);
  status.modelProviderOverrideActive = await hasModelProvider(settings?.[0] ?? path, options.readFile);
  if (!probe.supported) {
    return { ...status, reason: "请更新 AGY CLI / Update AGY CLI for --remote-agent and --settings" };
  }
  status.supportsRemoteAgentFlag = true;
  const key = JSON.stringify([probe.authKey, settings ?? path]);
  status.authKind = await authCache.get(key, options.runCommand, async () => {
    // The process must have no output pipes. Read only the exit code, even with an injected runner.
    const { code, timedOut } = await probe.run([...AGY_CLOUD_SETTINGS_ARGS, "login", "--status"], 15_000, "ignore");
    if (timedOut) return "unknown";
    if (code === 0) return "google-account";
    return code === 1 ? "none" : "unknown";
  }).catch(() => "unknown" as const);
  if (status.authKind === "none") return { ...status, reason: "请先登录 Google 账号 / Sign in with a Google account" };
  if (status.authKind === "unknown") return { ...status, reason: "无法确认 AGY 登录状态 / Could not confirm AGY login" };
  // CLI login alone cannot establish eligibility for remote execution.
  return { ...status, ready: true };
}
