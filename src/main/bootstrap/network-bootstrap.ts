import { app, session, type Session } from "electron";
import type { CoreSettings } from "../../shared/execution-contracts";
import { buildConfiguredProxyEnv, parseChromiumProxyDirective, type NetworkProxySettings } from "../../shared/network/network-proxy";
import type { LatestReleaseService } from "../agent-cli-update";
import type { installFloatingWorkspace } from "../floating-workspace/install-floating-workspace";
import { baseLoginEnvironment, setAiProxySettings, setNetworkProxySettings } from "../login-environment";
import { setDefaultProxySessionResolver } from "../network/electron-default-proxy-session";
import { electronAiHttpClient, electronHttpClient, getAiProxySession } from "../network/electron-http-client";
import { getElectronProxyCredentialsForChallenge, handleElectronProxyLogin } from "../network/electron-proxy-credentials";
import { installElectronProxyRequestGuard } from "../network/electron-proxy-request-guard";
import { setAiHttpClient, setMainHttpClient } from "../network/http-client";
import { createProxiedChatSocketFactory } from "../network/proxied-websocket";
import { applyElectronProxySettings, awaitProxySessionApplication, isProxySessionApplicationReady } from "../network/proxy-settings";
import type { RateLimitService } from "../rate-limits";
import type { installSurfaceWorkbench } from "../surface-workbench/install-surface-workbench";
import type { UpdateService } from "../updater";

export function installNetworkClients(additionalProxySessions: () => Array<Session | null | undefined>): Session {
  setDefaultProxySessionResolver(() => session.defaultSession);
  const aiProxySession = getAiProxySession();
  setMainHttpClient(electronHttpClient);
  setAiHttpClient(electronAiHttpClient);
  installElectronProxyRequestGuard(session.defaultSession);
  installElectronProxyRequestGuard(aiProxySession);
  app.on("login", (event, webContents, details, authInfo, callback) => {
    handleElectronProxyLogin(event, webContents, details, authInfo, callback, [
      session.defaultSession,
      aiProxySession,
      ...additionalProxySessions(),
    ]);
  });
  return aiProxySession;
}

type AppProxySettings = Pick<CoreSettings, "proxy" | "proxyBypassRules">;
type AiProxySettings = Pick<CoreSettings, "aiProxy" | "aiProxyBypassRules">;

export function toAppProxySettings(settings: AppProxySettings): NetworkProxySettings {
  return { httpProxyUrl: settings.proxy, httpProxyBypassRules: settings.proxyBypassRules };
}

export function toEffectiveAiProxySettings(settings: AppProxySettings & AiProxySettings): NetworkProxySettings {
  if (settings.aiProxy.trim()) {
    return { httpProxyUrl: settings.aiProxy, httpProxyBypassRules: settings.aiProxyBypassRules };
  }
  return toAppProxySettings(settings);
}

interface NetworkProxyOptions {
  aiProxySession: Session;
  getSettings(): CoreSettings;
  floatingWorkspace(): ReturnType<typeof installFloatingWorkspace> | undefined;
  surfaceWorkbench(): ReturnType<typeof installSurfaceWorkbench> | undefined;
  updateService(): UpdateService | undefined;
  agentCliLatestRelease(): LatestReleaseService | undefined;
  rateLimits(): RateLimitService | undefined;
}

export function createNetworkProxy({
  aiProxySession, getSettings, floatingWorkspace, surfaceWorkbench, updateService, agentCliLatestRelease, rateLimits,
}: NetworkProxyOptions) {
  const resolveBaseProxyEnv = (): Promise<Record<string, string | undefined>> =>
    baseLoginEnvironment().catch(() => process.env);
  const localTerminalProxyEnv = (): Record<string, string> => {
    const current = getSettings();
    if (!current.proxyLocalTerminals) return {};
    return buildConfiguredProxyEnv(toEffectiveAiProxySettings(current), { includeLoopback: true });
  };
  let proxyRetryTimer: ReturnType<typeof setTimeout> | undefined;
  const syncNetworkProxy = (
    settings: AppProxySettings & AiProxySettings,
    options: { refreshRateLimits?: boolean; allowRetry?: boolean } = {},
  ): Promise<void> => {
    if (proxyRetryTimer !== undefined) {
      clearTimeout(proxyRetryTimer);
      proxyRetryTimer = undefined;
    }
    const appProxySettings = toAppProxySettings(settings);
    const aiProxySettings = toEffectiveAiProxySettings(settings);
    setNetworkProxySettings(appProxySettings);
    setAiProxySettings(settings.aiProxy.trim() ? aiProxySettings : null);
    // Enqueue synchronously so the request guards hold cold requests before login-shell recovery settles.
    const defaultApply = applyElectronProxySettings(appProxySettings, { env: resolveBaseProxyEnv }).then(
      (applied) => {
        if (applied.source === "invalid-settings") {
          console.warn("[proxy] 已保存的应用代理设置无效，已回退默认网络路由");
        }
        return true;
      },
      (error) => {
        console.warn("[proxy] 应用网络代理设置失败", error);
        if (options.allowRetry !== false) {
          proxyRetryTimer = setTimeout(() => {
            proxyRetryTimer = undefined;
            if (!isProxySessionApplicationReady(session.defaultSession) || !isProxySessionApplicationReady(aiProxySession)) {
              void syncNetworkProxy(getSettings(), { allowRetry: false });
            }
          }, 2_000);
          proxyRetryTimer.unref();
        }
        return false;
      },
    );
    const aiApply = applyElectronProxySettings(aiProxySettings, {
      proxySession: aiProxySession,
      env: resolveBaseProxyEnv,
    }).then(
      (applied) => {
        if (applied.source === "invalid-settings") {
          console.warn("[proxy] 已保存的 AI 代理设置无效，已回退默认网络路由");
        }
        return true;
      },
      (error) => {
        console.warn("[proxy] 应用 AI 代理设置失败", error);
        if (options.allowRetry !== false && proxyRetryTimer === undefined) {
          proxyRetryTimer = setTimeout(() => {
            proxyRetryTimer = undefined;
            if (!isProxySessionApplicationReady(session.defaultSession) || !isProxySessionApplicationReady(aiProxySession)) {
              void syncNetworkProxy(getSettings(), { allowRetry: false });
            }
          }, 2_000);
          proxyRetryTimer.unref();
        }
        return false;
      },
    );
    const extraApplies = Promise.allSettled([
      floatingWorkspace()?.setProxy(appProxySettings, resolveBaseProxyEnv),
      surfaceWorkbench()?.setProxy(appProxySettings, resolveBaseProxyEnv),
      updateService()?.setProxy(appProxySettings),
    ]);
    agentCliLatestRelease()?.onProxyChanged();
    return Promise.all([defaultApply, aiApply, extraApplies]).then(([, aiOk]) => {
      if (aiOk && options.refreshRateLimits) {
        void rateLimits()?.refresh({ force: true }).catch(() => undefined);
      }
    });
  };
  return { resolveBaseProxyEnv, localTerminalProxyEnv, syncNetworkProxy };
}

export function createGeminiProxySocket(aiProxySession: Session) {
  return createProxiedChatSocketFactory(async (url) => {
    if (!await awaitProxySessionApplication(aiProxySession)) throw new Error("AI proxy session failed to apply");
    const target = new URL(url);
    target.search = "";
    const proxyUrl = parseChromiumProxyDirective(await aiProxySession.resolveProxy(target.href));
    if (!proxyUrl) return {};
    const proxy = new URL(proxyUrl);
    const port = Number(proxy.port) || (proxy.protocol === "https:" ? 443 : proxy.protocol === "http:" ? 80 : 1080);
    const credentials = getElectronProxyCredentialsForChallenge(aiProxySession, { isProxy: true, host: proxy.hostname, port });
    if (!credentials) return { proxyUrl };
    if (proxy.protocol !== "http:" && proxy.protocol !== "https:") throw new Error("Authenticated AI proxy requires HTTP(S) CONNECT");
    return { proxyUrl, authHeader: `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}` };
  });
}
