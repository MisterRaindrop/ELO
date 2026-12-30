import type { CodexCloudStatus } from "../../shared/cloud-sessions";
import { SYSTEM_ACCOUNT_ID } from "../../shared/provider-accounts";
import {
  CloudProbeCache, type CloudProbeOptions, type CloudProbeResult, prepareCloudProbe,
  resolveCloudExecutableWords, resolveCodexCloudLaunchEnv,
} from "./cloud-launch";

export interface CodexCloudStatusOptions extends CloudProbeOptions {
  accountEnv?: Readonly<Record<string, string>>;
  accountUnset?: readonly string[];
  isManagedAccount?: boolean;
  activeAccountId?: string;
  activeAccountLabel?: string;
}

// Short-lived even for the system profile, whose login can change outside ELO.
const authCache = new CloudProbeCache<CodexCloudStatus["authKind"]>(15_000);

export function invalidateCodexCloudAuthCache(): void {
  authCache.clear();
}

function authKind(result: CloudProbeResult): CodexCloudStatus["authKind"] {
  if (result.timedOut || result.code === null) return "unknown";
  // codex-cli 0.180 writes even successful login status to stderr.
  const text = (result.stderr ?? "") + "\n" + (result.stdout ?? "");
  if (result.code !== 0 || /Not logged in/iu.test(text)) return "none";
  if (/Logged in using ChatGPT/iu.test(text)) return "chatgpt";
  if (/API key configured/iu.test(text)) return "api_key";
  return "unknown";
}

function customBaseUrl(value?: string): boolean {
  if (!value?.trim()) return false;
  try {
    const url = new URL(value);
    return url.protocol !== "https:" || Boolean(url.username || url.password) ||
      (url.origin !== "https://api.openai.com" && url.origin !== "https://chatgpt.com");
  } catch {
    return true;
  }
}

export async function getCodexCloudStatus(options: CodexCloudStatusOptions = {}): Promise<CodexCloudStatus> {
  const { saved, activeAccountId, activeAccountLabel } = options;
  const status: CodexCloudStatus = {
    cliInstalled: false, supportsCloudFlag: false, authKind: "unknown", ready: false,
    ignoredExtraArgs: Boolean(saved?.extraArgs?.trim()),
    ...(activeAccountId ? { activeAccountId } : {}),
    ...(activeAccountLabel ? { activeAccountLabel } : {}),
  };
  let words: string[];
  try {
    words = resolveCloudExecutableWords("codex", saved?.commandOverride);
  } catch (error) {
    const reason = (error as Error).message;
    return { ...status, commandOverrideError: reason, reason };
  }

  const launch = resolveCodexCloudLaunchEnv({
    accountEnv: options.accountEnv, accountUnset: options.accountUnset,
    isManagedAccount: options.isManagedAccount ??
      (activeAccountId ? activeAccountId !== SYSTEM_ACCOUNT_ID : Boolean(options.accountEnv?.CODEX_HOME)),
    savedEnv: saved?.env, aiProxyEnv: options.aiProxyEnv, stripMoshiHooks: false,
  });
  const probe = await prepareCloudProbe("codex", words, launch, options);
  status.customBaseUrlWarning = customBaseUrl(probe ? probe.env.OPENAI_BASE_URL
    : launch.env.OPENAI_BASE_URL ?? (options.baseEnv ?? process.env).OPENAI_BASE_URL);
  if (!probe) return { ...status, reason: "未找到 Codex CLI / Codex CLI not found" };
  status.cliInstalled = true;
  status.cliVersion = probe.cliVersion;
  if (!probe.supported) {
    return { ...status, reason: "请更新 Codex CLI 以支持 --cloud 和 --env / Update Codex CLI for --cloud and --env" };
  }
  status.supportsCloudFlag = true;
  const key = JSON.stringify([probe.authKey, activeAccountId]);
  status.authKind = await authCache.get(key, options.runCommand, async () =>
    authKind(await probe.run(["login", "status"], 8_000)),
  ).catch(() => "unknown" as const);
  if (status.authKind === "api_key" || status.authKind === "none") {
    return { ...status, reason: "请使用 ChatGPT 账号登录 Codex / Sign in to Codex with ChatGPT" };
  }
  // Unknown is advisory in the UI and still needs a refresh when the window regains focus.
  if (status.authKind === "unknown") return { ...status, reason: "无法确认登录状态 / Could not confirm Codex login" };
  return { ...status, ready: true };
}
