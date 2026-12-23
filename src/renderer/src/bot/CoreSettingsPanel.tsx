import { useEffect, useMemo, useRef, useState } from "react";
import { botChannels, type OrphanWorktree } from "../../../shared/bot-contracts";
import { executionChannels, type CoreSettings } from "../../../shared/execution-contracts";
import {
  PROXY_URL_FAILURE_COPY,
  PROXY_URL_FAILURE_COPY_ZH,
  type ProxyUrlFailureCode,
} from "../../../shared/network/network-proxy";
import { ipcBotClient, type BotClient } from "./bot-client";
import { AgentAccessSettingsPage } from "./AgentAccessSettingsPage";
import type { Language } from "../../../shared/contracts";
import { activeLanguage } from "../locale";
import { PluginModelSection } from "./PluginModelSettingsSection";
import { ActivityAiSummarySettingsSection } from "./ActivityAiSummarySettingsSection";
import { KeyField } from "./SecretKeyField";
import { BotProgressSettingsPage } from "./BotProgressSettingsPage";
import { BotRuntimeSettingsPage } from "./BotRuntimeSettingsPage";
import { BotReviewSettingsPage } from "./BotReviewSettingsPage";
import { NetworkSettingsPage } from "./NetworkSettingsPage";
import { draftOf, settingsOf, type Draft } from "./core-settings-draft";

/** The Bot Core pages of the settings window. */
export type CorePage = "progress" | "runtime" | "spec" | "agents" | "models" | "network" | "cleanup";

const SAVE_DELAY_MS = 500;

/**
 * Bot Core's settings as pages of the one settings window. Changes are saved on their own once they
 * are valid, like the display settings beside them; there is no separate Save button.
 */
export function CoreSettingsPanel({ page, client: providedClient, language, onOpenProviders }: { page: CorePage; client?: BotClient; language?: Language; onOpenProviders?: () => void }): React.JSX.Element {
  const lang = activeLanguage(language);
  const t = (zh: string, en: string): string => lang === "en" ? en : zh;
  const statusText = (text: string, proxyErrorCode?: ProxyUrlFailureCode): string => {
    if (lang !== "en") return text;
    if (proxyErrorCode) return PROXY_URL_FAILURE_COPY[proxyErrorCode];
    let out = text
      .replace(/^读取失败：/u, "Failed to load: ")
      .replace(/^没有保存：/u, "Not saved: ");
    for (const [code, zh] of Object.entries(PROXY_URL_FAILURE_COPY_ZH) as Array<[ProxyUrlFailureCode, string]>) {
      out = out.replace(zh, PROXY_URL_FAILURE_COPY[code]);
    }
    return out;
  };
  const client = useMemo(() => providedClient ?? ipcBotClient(), [providedClient]);
  const [draft, setDraft] = useState<Draft>();
  const [status, setStatus] = useState<{
    kind: "saved" | "pending" | "error";
    text: string;
    proxyErrorCode?: ProxyUrlFailureCode;
    aiProxyErrorCode?: ProxyUrlFailureCode;
  }>({ kind: "saved", text: "" });
  const [agentSecrets, setAgentSecrets] = useState<Record<string, boolean>>({});
  const [savedRevision, setSavedRevision] = useState(0);
  const [orphans, setOrphans] = useState<OrphanWorktree[]>();
  const saved = useRef<string>("");
  /** A valid change waiting for its save delay. */
  const pendingSave = useRef<CoreSettings | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    void client.invoke<CoreSettings>(executionChannels.settingsGet).then((settings) => {
      if (cancelled || !settings) return;
      saved.current = JSON.stringify(settings);
      setDraft(draftOf(settings));
    }).catch((error: unknown) => {
      if (!cancelled) setStatus({ kind: "error", text: `读取失败：${error instanceof Error ? error.message : String(error)}` });
    });
    void client.invoke<Record<string, boolean>>(botChannels.agentSecretStatus).then((value) => { if (!cancelled) setAgentSecrets(value ?? {}); }).catch(() => undefined);
    void client.invoke<OrphanWorktree[]>(botChannels.orphanWorktrees).then((list) => { if (!cancelled) setOrphans(Array.isArray(list) ? list : []); }).catch(() => { if (!cancelled) setOrphans([]); });
    return () => { cancelled = true; };
  }, [client]);

  useEffect(() => {
    pendingSave.current = undefined;
    if (!draft) return;
    const result = settingsOf(draft, lang);
    if ("error" in result) {
      setStatus({
        kind: "error",
        text: result.error,
        ...(result.proxyErrorCode ? { proxyErrorCode: result.proxyErrorCode } : {}),
        ...(result.aiProxyErrorCode ? { aiProxyErrorCode: result.aiProxyErrorCode } : {}),
      });
      return;
    }
    const text = JSON.stringify(result.settings);
    // Back to what is saved (a wrong value undone, or a provider chosen again): no error or wait is left showing.
    if (text === saved.current) {
      setStatus((current) => current.kind === "saved" ? current : { kind: "saved", text: "" });
      return;
    }
    setStatus({ kind: "pending", text: lang === "en" ? "Saving…" : "正在保存…" });
    pendingSave.current = result.settings;
    const timer = window.setTimeout(() => {
      pendingSave.current = undefined;
      void client.invoke<CoreSettings>(executionChannels.settingsSave, result.settings).then(() => {
        saved.current = text;
        setSavedRevision((value) => value + 1);
        setStatus({ kind: "saved", text: lang === "en" ? "Saved" : "已保存" });
      }).catch((error: unknown) => setStatus({ kind: "error", text: `没有保存：${error instanceof Error ? error.message : String(error)}` }));
    }, SAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [client, draft, lang]);

  // Closing the window or turning to a display page unmounts these pages; a change still
  // waiting for its delay is saved then instead of being dropped.
  useEffect(() => () => {
    const settings = pendingSave.current;
    pendingSave.current = undefined;
    if (settings) void client.invoke(executionChannels.settingsSave, settings).catch((error: unknown) => console.error("Bot Core settings were not saved on close:", error));
  }, [client]);

  const activeProxyErrorCode = status.proxyErrorCode ?? status.aiProxyErrorCode;
  if (!draft) return <div className="settings-core"><p className="settings-core__status">{statusText(status.text, activeProxyErrorCode) || (lang === "en" ? "Loading…" : "正在读取…")}</p></div>;
  const set = <K extends keyof Draft>(key: K, value: Draft[K]): void => setDraft((current) => current && { ...current, [key]: value });
  const statusLine = status.text ? <p className={`settings-core__status settings-core__status--${status.kind}`} role="status">{lang === "en" && status.kind !== "error" ? (status.kind === "pending" ? "Saving…" : "Saved") : statusText(status.text, activeProxyErrorCode)}</p> : null;

  if (page === "runtime") return <BotRuntimeSettingsPage draft={draft} set={set} statusLine={statusLine} language={lang} client={client} />;
  if (page === "progress") return <BotProgressSettingsPage language={lang} draft={draft} set={set} statusLine={statusLine} />;
  if (page === "spec") return <BotReviewSettingsPage language={lang} draft={draft} set={set} statusLine={statusLine} onError={(text) => setStatus({ kind: "error", text })} />;
  if (page === "agents") return <AgentAccessSettingsPage language={lang} client={client} agentSecrets={agentSecrets} onSecretsChange={setAgentSecrets} onOpenProviders={onOpenProviders} />;

  if (page === "models") return (
    <div className="settings-core">
      <PluginModelSection value={draft.pluginModel} onChange={(value) => set("pluginModel", value)} client={client} agentSecrets={agentSecrets} onSecretsChange={setAgentSecrets} language={lang} />
      <ActivityAiSummarySettingsSection client={client} pluginModel={draft.pluginModel} agentSecrets={agentSecrets} savedRevision={savedRevision} language={lang} />
      {draft.pluginModel.provider !== "deepseek" ? (
        <section className="display-settings__section" aria-label={t("DeepSeek Agent 密钥", "DeepSeek Agent API key")}>
          <div>
            <strong>{t("DeepSeek Agent 密钥", "DeepSeek Agent API key")}</strong>
            <p>{t("独立管理 DeepSeek Agent（经 OpenCode）使用的密钥，保存不会更改上方当前选中的插件模型服务商。", "Manage the key used by DeepSeek Agent (via OpenCode) independently. Saving does not change the active plugin model provider above.")}</p>
          </div>
          <KeyField
            client={client}
            secretId="deepseek"
            label={t("DeepSeek Agent 密钥", "DeepSeek Agent API key")}
            agentSecrets={agentSecrets}
            onChange={setAgentSecrets}
            language={lang}
          />
        </section>
      ) : null}
      {statusLine}
    </div>
  );

  if (page === "network") {
    return (
      <NetworkSettingsPage
        draft={draft}
        set={set}
        statusLine={statusLine}
        language={lang}
        proxyErrorCode={status.proxyErrorCode}
        aiProxyErrorCode={status.aiProxyErrorCode}
      />
    );
  }

  return <OrphanSection language={lang} client={client} orphans={orphans} onChange={setOrphans} />;
}

function OrphanSection({ client, orphans, onChange, language }: { language: Language; client: BotClient; orphans?: OrphanWorktree[]; onChange(value: OrphanWorktree[]): void }): React.JSX.Element {
  const t = (zh: string, en: string): string => language === "en" ? en : zh;
  const [picks, setPicks] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState("");
  const remove = async (): Promise<void> => {
    setConfirming(false);
    try {
      const outcome = await client.invoke<{ removed: string[]; refused: Array<{ path: string; reason: string }> }>(botChannels.orphanWorktreeRemove, { paths: picks });
      setResult(outcome.refused.length ? t(`有 ${outcome.refused.length} 个没有删除：${outcome.refused.map((entry) => `${entry.path}：${entry.reason}`).join("；")}`, `${outcome.refused.length} not deleted: ${outcome.refused.map((entry) => `${entry.path}: ${orphanReason(entry.reason)}`).join("; ")}`) : t(`已删除 ${outcome.removed.length} 个。`, `Deleted ${outcome.removed.length}.`));
    } catch (error) {
      setResult(t(`没有删除：${error instanceof Error ? error.message : String(error)}`, `Not deleted: ${error instanceof Error ? error.message : String(error)}`));
    }
    setPicks([]);
    const list = await client.invoke<OrphanWorktree[]>(botChannels.orphanWorktrees).catch(() => []);
    onChange(Array.isArray(list) ? list : []);
  };
  return (
    <div className="settings-core">
      <section className="display-settings__section">
        <div><strong>{t("可清理的 worktree", "Unused worktrees")}</strong><p>{t("对应的群聊或任务已删除；分支会保留，有未提交改动的不能删。", "Their group chat or task was deleted. Branches are kept; worktrees with uncommitted changes cannot be deleted.")}</p></div>
        {orphans === undefined ? <p>{t("正在查找…", "Searching…")}</p> : orphans.length === 0 ? <p>{t("没有可清理的 worktree。", "No unused worktrees.")}</p> : (
          <>
            <ul className="settings-core__orphans">
              {orphans.map((orphan) => (
                <li key={orphan.path}>
                  <label>
                    <input type="checkbox" disabled={orphan.dirty} aria-label={orphan.path} checked={picks.includes(orphan.path)}
                      onChange={() => setPicks((current) => current.includes(orphan.path) ? current.filter((path) => path !== orphan.path) : [...current, orphan.path])} />
                    <span><code>{orphan.path}</code><small>{[orphan.branch ? t(`分支 ${orphan.branch}`, `Branch ${orphan.branch}`) : "", orphan.dirty ? t("有未提交的改动", "Uncommitted changes") : ""].filter(Boolean).join(" · ")}</small></span>
                  </label>
                </li>
              ))}
            </ul>
            <div className="settings-core__actions">
              {confirming ? (
                <>
                  <span>{t(`删除选中的 ${picks.length} 个 worktree 目录？分支会保留。`, `Delete ${picks.length} selected worktree folders? Branches will be kept.`)}</span>
                  <button type="button" className="settings-core__button" onClick={() => setConfirming(false)}>{t("取消", "Cancel")}</button>
                  <button type="button" className="settings-core__button settings-core__button--danger" onClick={() => void remove()}>{t("删除", "Delete")}</button>
                </>
              ) : <button type="button" className="settings-core__button" disabled={!picks.length} onClick={() => setConfirming(true)}>{t("删除选中的", "Delete selected")}</button>}
            </div>
          </>
        )}
        {result ? <p role="status">{result}</p> : null}
      </section>
    </div>
  );
}

/** Reasons owned by the cleanup service; paths and unknown diagnostics are preserved. */
function orphanReason(reason: string): string {
  const reasons: Record<string, string> = { "不是可清理的 worktree": "Not an unused worktree", "有未提交的改动": "Uncommitted changes" };
  return reasons[reason] ?? reason;
}
