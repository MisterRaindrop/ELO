import { constants } from "node:fs";
import { access, lstat, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { DailyChatNativeDriver } from "../../../shared/daily-chat";
import { providerAccountSpec, SYSTEM_ACCOUNT_ID } from "../../../shared/provider-accounts";
import { claudeChatEnvironment } from "../../structured-chat/claude-chat";
import { withoutTerminalVariables } from "../../structured-chat/connection";

export type NativeProvider = DailyChatNativeDriver;

export interface ResolvedDailyCliLaunch {
  executable: string;
  /** The complete local environment with the exact account profile overlaid. */
  env: NodeJS.ProcessEnv;
  /** Masks process-level credentials, including at the SDK's actual spawn boundary. */
  unset?: readonly string[];
}

type NativeCliLaunchResolver<P extends NativeProvider> = (provider: P, accountId: string) =>
  ResolvedDailyCliLaunch | undefined | Promise<ResolvedDailyCliLaunch | undefined>;

export const ACCOUNT_UNAVAILABLE = "原账号已移除或不可用，请重新登录或新建对话。";
const CLI_UNAVAILABLE = "本机 CLI 不可用，请检查安装和登录状态。";
const managedCredentialOverrides: Record<NativeProvider, readonly string[]> = {
  claude: [
    "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
  ],
  antigravity: [],
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL"],
};

export async function resolveIsolatedNativeCliLaunch<P extends NativeProvider>(
  provider: P, accountId: string, resolveCliLaunch: NativeCliLaunchResolver<P>,
): Promise<ResolvedDailyCliLaunch> {
  const managed = accountId !== SYSTEM_ACCOUNT_ID;
  if (managed && provider === "antigravity") throw new Error(ACCOUNT_UNAVAILABLE);
  const unavailable = new Error(managed ? ACCOUNT_UNAVAILABLE : CLI_UNAVAILABLE);
  try {
    const resolved = await resolveCliLaunch(provider, accountId);
    if (!resolved || !isAbsolute(resolved.executable)) throw unavailable;
    await access(resolved.executable, constants.X_OK);
    if (!(await stat(resolved.executable)).isFile()) throw unavailable;
    const spec = providerAccountSpec(provider);
    const unset = [...new Set([
      ...(resolved.unset ?? []),
      ...(managed ? [...(spec.maskedEnvVars ?? []), ...managedCredentialOverrides[provider]] : []),
    ])].sort();
    const env = applyNativeCliSpawnEnv(provider, { ...resolved, unset });
    if (managed) {
      const profile = spec.profileEnvVar && env[spec.profileEnvVar];
      if (!profile || !isAbsolute(profile) || !(await lstat(profile)).isDirectory()) throw unavailable;
    }
    return { executable: resolved.executable, env, unset };
  } catch {
    throw unavailable;
  }
}

export function applyNativeCliSpawnEnv(
  provider: NativeProvider, resolved: ResolvedDailyCliLaunch, baseEnv = resolved.env,
): NodeJS.ProcessEnv {
  const env = withoutTerminalVariables(baseEnv);
  const profileKey = providerAccountSpec(provider).profileEnvVar;
  if (profileKey && resolved.env[profileKey]) env[profileKey] = resolved.env[profileKey];
  for (const key of resolved.unset ?? []) delete env[key];
  return provider === "claude" ? claudeChatEnvironment(env) : env;
}
