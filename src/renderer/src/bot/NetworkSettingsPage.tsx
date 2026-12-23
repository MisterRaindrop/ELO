import { useState } from "react";
import {
  PROXY_URL_FAILURE_COPY,
  PROXY_URL_FAILURE_COPY_ZH,
  type ProxyUrlFailureCode,
} from "../../../shared/network/network-proxy";
import { BotSettingSwitch } from "./BotRuntimeSettingsPage";
import type { CoreSettingsPageProps } from "./core-settings-page-props";

export interface NetworkSettingsPageProps extends CoreSettingsPageProps {
  proxyErrorCode?: ProxyUrlFailureCode;
  aiProxyErrorCode?: ProxyUrlFailureCode;
}

export function NetworkSettingsPage({
  draft,
  set,
  statusLine,
  language = "zh-CN",
  proxyErrorCode,
  aiProxyErrorCode,
}: NetworkSettingsPageProps): React.JSX.Element {
  const en = language === "en";
  const t = (zh: string, enText: string): string => (en ? enText : zh);
  const [appExpanded, setAppExpanded] = useState(true);
  const [aiExpanded, setAiExpanded] = useState(true);
  const hasProxyError = Boolean(proxyErrorCode);
  const proxyErrorMessage = proxyErrorCode
    ? (en ? PROXY_URL_FAILURE_COPY[proxyErrorCode] : PROXY_URL_FAILURE_COPY_ZH[proxyErrorCode])
    : "";
  const hasAiProxyError = Boolean(aiProxyErrorCode);
  const aiProxyErrorMessage = aiProxyErrorCode
    ? (en ? PROXY_URL_FAILURE_COPY[aiProxyErrorCode] : PROXY_URL_FAILURE_COPY_ZH[aiProxyErrorCode])
    : "";

  return (
    <div className="settings-core">
      <section className="display-settings__section">
        <div>
          <strong>{t("应用代理", "App proxy")}</strong>
          <p>
            {t(
              "用于应用更新（GitHub Releases）、内置浏览器与连接器。留空以使用系统代理设置和继承的代理环境变量。",
              "Used for app updates (GitHub Releases), built-in browser, and connectors. Leave empty to use system proxy settings and inherited proxy environment variables.",
            )}
          </p>
        </div>

        <button
          type="button"
          className="settings-network__toggle"
          aria-expanded={appExpanded}
          onClick={() => setAppExpanded((current) => !current)}
        >
          <span>{t("配置应用代理", "Configure app proxy")}</span>
          <svg
            className={`settings-network__chevron${appExpanded ? " is-open" : ""}`}
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>

        {appExpanded ? (
          <div className="settings-network__panel">
            <div className="settings-core__field settings-network__field">
              <label htmlFor="settings-http-proxy-url">{t("应用代理", "App proxy")}</label>
              <input
                id="settings-http-proxy-url"
                type="text"
                className="mono"
                placeholder="http://127.0.0.1:7890"
                autoCapitalize="none"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                value={draft.proxy}
                aria-invalid={hasProxyError}
                onChange={(event) => set("proxy", event.target.value)}
              />
              {hasProxyError ? (
                <small className="settings-network__error">{proxyErrorMessage}</small>
              ) : (
                <small>
                  {t(
                    "支持 HTTP、HTTPS、SOCKS、SOCKS4、SOCKS5 和 SOCKS5h。",
                    "Supports HTTP, HTTPS, SOCKS, SOCKS4, SOCKS5, and SOCKS5h URLs.",
                  )}
                </small>
              )}
            </div>

            <div className="settings-core__field settings-network__field">
              <label htmlFor="settings-http-proxy-bypass-rules">{t("应用代理绕过规则", "App proxy bypass rules")}</label>
              <textarea
                id="settings-http-proxy-bypass-rules"
                rows={2}
                className="mono settings-network__textarea"
                placeholder="localhost, 127.0.0.1, *.internal"
                autoCapitalize="none"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                value={draft.proxyBypassRules}
                onChange={(event) => set("proxyBypassRules", event.target.value)}
              />
              <small>
                {t(
                  "可选，用逗号、分号或换行符分隔主机。",
                  "Optional. Separate hosts with commas, semicolons, or new lines.",
                )}
              </small>
            </div>
          </div>
        ) : null}
      </section>

      <section className="display-settings__section">
        <div>
          <strong>{t("AI 代理", "AI proxy")}</strong>
          <p>
            {t(
              "用于 AI 模型接口、额度查询与本机 Agent（Claude Code、Codex、Antigravity 等）。留空则回退到上方的应用代理。",
              "Used for AI model APIs, quota checks, and local Agents (Claude Code, Codex, Antigravity, etc.). Leave empty to fall back to the app proxy above.",
            )}
          </p>
        </div>

        <button
          type="button"
          className="settings-network__toggle"
          aria-expanded={aiExpanded}
          onClick={() => setAiExpanded((current) => !current)}
        >
          <span>{t("配置 AI 代理", "Configure AI proxy")}</span>
          <svg
            className={`settings-network__chevron${aiExpanded ? " is-open" : ""}`}
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>

        {aiExpanded ? (
          <div className="settings-network__panel">
            <div className="settings-core__field settings-network__field">
              <label htmlFor="settings-ai-proxy-url">{t("AI 代理", "AI proxy")}</label>
              <input
                id="settings-ai-proxy-url"
                type="text"
                className="mono"
                placeholder="http://127.0.0.1:7890"
                autoCapitalize="none"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                value={draft.aiProxy}
                aria-invalid={hasAiProxyError}
                onChange={(event) => set("aiProxy", event.target.value)}
              />
              {hasAiProxyError ? (
                <small className="settings-network__error">{aiProxyErrorMessage}</small>
              ) : (
                <small>
                  {t(
                    "支持 HTTP、HTTPS、SOCKS、SOCKS4、SOCKS5 和 SOCKS5h；留空时自动沿用应用代理。",
                    "Supports HTTP, HTTPS, SOCKS, SOCKS4, SOCKS5, and SOCKS5h URLs. Falls back to the app proxy when empty.",
                  )}
                </small>
              )}
            </div>

            <div className="settings-core__field settings-network__field">
              <label htmlFor="settings-ai-proxy-bypass-rules">{t("AI 代理绕过规则", "AI proxy bypass rules")}</label>
              <textarea
                id="settings-ai-proxy-bypass-rules"
                rows={2}
                className="mono settings-network__textarea"
                placeholder="localhost, 127.0.0.1, *.internal"
                autoCapitalize="none"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                value={draft.aiProxyBypassRules}
                onChange={(event) => set("aiProxyBypassRules", event.target.value)}
              />
              <small>
                {t(
                  "可选，用逗号、分号或换行符分隔主机。",
                  "Optional. Separate hosts with commas, semicolons, or new lines.",
                )}
              </small>
            </div>

            <BotSettingSwitch
              label={t("将 AI 代理应用到本机终端", "Apply AI proxy to local terminals")}
              detail={t(
                "开启后，新建的本机终端会继承上述 AI 代理与绕过规则（未填时回退应用代理）；关闭后，本机终端保持自身 Shell 环境，仅本机 Agent 与 AI 请求使用此代理。",
                "When on, new local terminals inherit the AI proxy and bypass rules above (or the app proxy when empty). When off, local terminals keep their own shell environment while local Agents and AI requests still use this proxy.",
              )}
              checked={draft.proxyLocalTerminals}
              onChange={(value) => set("proxyLocalTerminals", value)}
            />
          </div>
        ) : null}
      </section>
      {statusLine}
    </div>
  );
}
