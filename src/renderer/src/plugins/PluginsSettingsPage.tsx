// 设置 → 插件: Orca-inspired plugin catalog overview (All / Enabled / Disabled filter, search,
// category chips, compact visual cards) with a dedicated detail view for settings, schedules,
// commands, MCP tools, and permissions.
// Layout adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { HostSnapshot, Language } from "../../../shared/contracts";
import { PLUGIN_CAPABILITY_LABELS } from "../../../shared/plugins/plugin-capabilities";
import { pluginChannels, type PluginSummary, type PluginWorkerState } from "../../../shared/plugins/plugin-ipc";
import type { PluginSetting } from "../../../shared/plugins/plugin-manifest";
import { localizePlugin, pluginUiError } from "../../../shared/plugins/plugin-language";
import { SettingsDisclosure, SettingsSegmented } from "../forms/orca-settings-controls";
import { VoiceRuntimePanel } from "../voice/VoiceRuntimePanel";
import { updateVoiceFeatureSettings, useVoiceFeatureSettings } from "../voice/voice-plugin";
import { PluginInstallDialog } from "./PluginInstallDialog";
import { ThirdPartyPluginsSection } from "./ThirdPartyPluginsSection";
import { SKIN_STUDIO_PLUGIN_KEY, VOICE_ASSISTANT_PLUGIN_KEY } from "./builtin-keys";
import "./plugins.css";

const workerStates: Record<PluginWorkerState, string> = {
  stopped: "未运行",
  starting: "正在启动",
  running: "运行中",
  restarting: "崩溃后正在重启",
  errored: "多次崩溃，已停止",
  draining: "正在空闲退出",
  idle: "已空闲退出，按需启动",
};

const runStates: Record<string, string> = {
  pending: "等待中",
  running: "运行中",
  retry_wait: "失败，等待重试",
  succeeded: "成功",
  failed: "失败",
  skipped: "已跳过",
};

const enStates: Record<string, string> = {
  pending: "Pending",
  running: "Running",
  retry_wait: "Failed, retrying",
  succeeded: "Succeeded",
  failed: "Failed",
  skipped: "Skipped",
};

const enWorkers: Record<PluginWorkerState, string> = {
  stopped: "Stopped",
  starting: "Starting",
  running: "Running",
  restarting: "Restarting after a crash",
  errored: "Stopped after repeated crashes",
  draining: "Shutting down while idle",
  idle: "Idle, starts on demand",
};

const enCapabilities: Record<keyof typeof PLUGIN_CAPABILITY_LABELS, string> = {
  "hosts:read": "Read computers (no addresses or credentials)",
  "remote:read": "Read declared paths on computers",
  "agent:read": "Read Agent session info",
  "storage:own": "Own data folder",
  "secrets:own": "Own Keychain secrets",
  "settings:own": "Own settings",
  "model:complete": "Use the plugin model (Settings → AI Provider Accounts)",
  "notifications:show": "Show system notifications",
  "mcp:provide": "Provide MCP tools to Agents",
};

const message = (reason: unknown): string =>
  reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "") : String(reason);

export { SKIN_STUDIO_PLUGIN_KEY, VOICE_ASSISTANT_PLUGIN_KEY } from "./builtin-keys";

const voiceAssistant: Omit<PluginSummary, "enabled"> = {
  key: VOICE_ASSISTANT_PLUGIN_KEY,
  id: "voice-assistant",
  name: "语音助手",
  nameEn: "Voice Assistant",
  description: "使用 Codex、Gemini Live 或本地语音通话，并管理会话权限与运行时。",
  descriptionEn: "Talk with Codex, Gemini Live, or local voice, and manage session permissions and the runtime.",
  workerState: "idle",
  badge: 0,
  panels: [],
  commands: [],
  settings: [],
  settingValues: {},
  capabilities: [],
  remotePaths: [],
  schedules: [],
  mcpTools: [],
};

const voiceSearchKeywords = "语音 Voice Gemini Codex LiveKit Qwen";

type PluginFilterTab = "all" | "enabled" | "disabled";
type PluginCategory = "all" | "appearance" | "workflow";

function pluginCategory(plugin: PluginSummary): Exclude<PluginCategory, "all"> {
  if (plugin.key === SKIN_STUDIO_PLUGIN_KEY || plugin.id === "skin-studio") return "appearance";
  return "workflow";
}

export interface PluginsSettingsPageProps {
  language?: Language;
  plugins: PluginSummary[];
  hosts: readonly HostSnapshot[];
  onChange(plugins: PluginSummary[]): void;
  onOpenSkinStudio?(): void;
  onOpenVoice?(): void;
  initialSelectedKey?: string | null;
  /** Render the single plugin's detail view directly without catalog filters or a back button (e.g. Settings › Knowledge). */
  singlePlugin?: boolean;
  /** Enables the third-party plugin install dialog and uninstall action for non-bundled plugins. */
  enableThirdPartyInstall?: boolean;
  /** Optional IPC invoker override for testing or bridged callers. */
  invoke?<T>(channel: string, payload?: unknown): Promise<T>;
}

/** 设置 → 插件: compact Orca-style plugin catalog grid with drill-down detail view. */
export function PluginsSettingsPage({
  plugins,
  hosts,
  onChange,
  onOpenSkinStudio,
  onOpenVoice,
  initialSelectedKey = null,
  singlePlugin = false,
  language = "zh-CN",
  enableThirdPartyInstall = false,
  invoke: invokeProp,
}: PluginsSettingsPageProps): React.JSX.Element {
  const t = (zh: string, en: string): string => (language === "en" ? en : zh);
  const { realtimeVoiceEnabled } = useVoiceFeatureSettings();
  const [filterTab, setFilterTab] = useState<PluginFilterTab>("all");
  const [category, setCategory] = useState<PluginCategory>("all");
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState(initialSelectedKey);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [pageError, setPageError] = useState("");
  const [pageNotice, setPageNotice] = useState("");
  const [installDialogOpen, setInstallDialogOpen] = useState(false);

  const localized = useMemo(() => {
    const entries = plugins.map((plugin) => localizePlugin(plugin, language));
    if (!singlePlugin) entries.push(localizePlugin({ ...voiceAssistant, enabled: realtimeVoiceEnabled }, language));
    return entries;
  }, [plugins, language, realtimeVoiceEnabled, singlePlugin]);

  const selectedPlugin = localized.find((item) => item.key === selectedKey);

  useEffect(() => {
    if (selectedKey && !selectedPlugin) setSelectedKey(null);
  }, [selectedKey, selectedPlugin]);

  const enabledCount = localized.filter((item) => item.enabled).length;
  const disabledCount = localized.length - enabledCount;

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return localized.filter((plugin) => {
      if (filterTab === "enabled" && !plugin.enabled) return false;
      if (filterTab === "disabled" && plugin.enabled) return false;
      if (category !== "all" && pluginCategory(plugin) !== category) return false;
      if (!needle) return true;
      const hay = [
        plugin.name,
        plugin.description ?? "",
        plugin.id,
        plugin.key === VOICE_ASSISTANT_PLUGIN_KEY ? voiceSearchKeywords : "",
        ...plugin.commands.map((c) => c.title),
        ...plugin.mcpTools.map((m) => m.name),
      ].join(" ").toLocaleLowerCase();
      return hay.includes(needle);
    });
  }, [localized, filterTab, category, query]);

  const invoke = <T,>(channel: string, payload?: unknown): Promise<T> =>
    invokeProp ? invokeProp<T>(channel, payload) : window.moshi.invoke<T>(channel, payload);

  const refreshPlugins = async (): Promise<void> => {
    try {
      const updated = await invoke<PluginSummary[]>(pluginChannels.list);
      if (Array.isArray(updated)) onChange(updated);
    } catch {
      // Ignore if plugins:list is unavailable in this context.
    }
  };

  const uninstallPlugin = (plugin: PluginSummary): void => {
    setPageError("");
    setPageNotice("");
    setBusyKey(plugin.key);
    void invoke<{ ok: boolean; error?: string }>("plugins:uninstall", { pluginId: plugin.id })
      .then(async (res) => {
        if (!res || !res.ok) {
          setPageError(res?.error || t("卸载插件失败。", "Could not uninstall plugin."));
          return;
        }
        await refreshPlugins();
        setSelectedKey(null);
        setPageNotice(t(`已卸载插件：${plugin.name}`, `Uninstalled plugin: ${plugin.name}`));
      }, (reason: unknown) => {
        setPageError(pluginUiError(message(reason), language));
      })
      .finally(() => setBusyKey(null));
  };

  const runPluginAction = (key: string, work: () => Promise<PluginSummary[] | unknown>, done?: string): void => {
    setPageError("");
    setPageNotice("");
    setBusyKey(key);
    void work()
      .then((result) => {
        if (Array.isArray(result)) onChange(result as PluginSummary[]);
        if (done) setPageNotice(done);
      }, (reason: unknown) => {
        setPageError(pluginUiError(message(reason), language));
      })
      .finally(() => setBusyKey(null));
  };

  const changePluginEnabled = (key: string, enabled: boolean): void => {
    runPluginAction(key, () => key === VOICE_ASSISTANT_PLUGIN_KEY
      ? updateVoiceFeatureSettings({ realtimeVoiceEnabled: enabled })
      : invoke(pluginChannels.setEnabled, { key, enabled }));
  };

  const backToCatalog = (): void => {
    setPageError("");
    setPageNotice("");
    setSelectedKey(null);
  };

  if (singlePlugin && localized.length === 0) {
    return (
      <div className="settings-core">
        <p className="settings-core__status">{t("没有找到自带插件。", "No bundled plugins found.")}</p>
      </div>
    );
  }

  const activePlugin = singlePlugin ? localized[0] : selectedPlugin;

  if (activePlugin?.key === VOICE_ASSISTANT_PLUGIN_KEY && !singlePlugin) {
    return (
      <VoiceDetailView
        language={language}
        plugin={activePlugin}
        busy={busyKey === activePlugin.key}
        error={pageError}
        onBack={backToCatalog}
        onToggle={(enabled) => changePluginEnabled(activePlugin.key, enabled)}
        onOpenVoice={onOpenVoice}
      />
    );
  }

  if (activePlugin) {
    const canUninstall = enableThirdPartyInstall && !singlePlugin && !activePlugin.key.startsWith("moshi.");
    return (
      <PluginDetailView
        language={language}
        plugin={activePlugin}
        hosts={hosts}
        busy={busyKey === activePlugin.key}
        error={pageError}
        notice={pageNotice}
        onBack={singlePlugin ? undefined : backToCatalog}
        onToggle={(enabled) => changePluginEnabled(activePlugin.key, enabled)}
        onAct={(work, done) => runPluginAction(activePlugin.key, work, done)}
        onOpenSkinStudio={activePlugin.key === SKIN_STUDIO_PLUGIN_KEY ? onOpenSkinStudio : undefined}
        onUninstall={canUninstall ? () => uninstallPlugin(activePlugin) : undefined}
        invoke={invoke}
      />
    );
  }

  return (
    <div className="plugin-catalog">
      <div className="plugin-catalog__toolbar">
        <SettingsSegmented<PluginFilterTab>
          ariaLabel={t("插件状态筛选", "Filter plugins by status")}
          value={filterTab}
          onChange={setFilterTab}
          options={[
            { value: "all", label: t(`全部 ${localized.length}`, `All ${localized.length}`) },
            { value: "enabled", label: t(`已启用 ${enabledCount}`, `Enabled ${enabledCount}`) },
            { value: "disabled", label: t(`未启用 ${disabledCount}`, `Disabled ${disabledCount}`) },
          ]}
        />
        <label className="plugin-catalog__search">
          <svg aria-hidden="true" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input
            type="search"
            aria-label={t("搜索插件", "Search plugins")}
            placeholder={t("搜索插件、命令或 MCP 工具…", "Search plugins, commands, or MCP tools…")}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
        </label>
        {enableThirdPartyInstall ? (
          <button
            type="button"
            className="settings-button settings-button--primary settings-button--small"
            onClick={() => setInstallDialogOpen(true)}
          >
            {t("安装第三方插件…", "Install third-party plugin…")}
          </button>
        ) : null}
      </div>

      <div className="plugin-catalog__categories" role="tablist" aria-label={t("插件分类", "Plugin categories")}>
        {([
          ["all", t("全部", "All")],
          ["appearance", t("外观与主题", "Appearance")],
          ["workflow", t("知识与工作流", "Knowledge & workflows")],
        ] as const).map(([catId, label]) => (
          <button
            key={catId}
            type="button"
            role="tab"
            aria-selected={category === catId}
            className={`plugin-catalog__chip${category === catId ? " plugin-catalog__chip--active" : ""}`}
            onClick={() => setCategory(catId)}
          >
            <CategoryIcon category={catId} />
            <span>{label}</span>
          </button>
        ))}
      </div>

      {pageError ? <p className="settings-core__status settings-core__status--error" role="alert">{pageError}</p> : null}
      {pageNotice && !pageError ? <p className="settings-core__status" role="status">{pageNotice}</p> : null}

      {filtered.length === 0 ? (
        <div className="plugin-catalog__empty">
          <strong>{t("没有匹配的插件", "No matching plugins")}</strong>
          <p>{t("试试切换状态筛选或清空搜索关键词。", "Try switching the filter tab or clearing your search query.")}</p>
        </div>
      ) : (
        <div className="plugin-catalog__grid">
          {filtered.map((plugin) => {
            const cat = pluginCategory(plugin);
            const busy = busyKey === plugin.key;
            const usable = !plugin.error;
            const isVoice = plugin.key === VOICE_ASSISTANT_PLUGIN_KEY;
            const openPlugin = isVoice ? onOpenVoice : plugin.key === SKIN_STUDIO_PLUGIN_KEY ? onOpenSkinStudio : undefined;
            const statusText = plugin.error
              ? t("无法运行", "Error")
              : !plugin.enabled
                ? t("未启用", "Disabled")
                : plugin.workerState === "errored"
                  ? t("异常", "Crashed")
                  : t("已启用", "Enabled");
            const statusTone = plugin.error || plugin.workerState === "errored"
              ? "error"
              : plugin.enabled
                ? "ok"
                : "muted";
            const metaBadges: string[] = [];
            if (plugin.commands.length) metaBadges.push(t(`${plugin.commands.length} 个命令`, `${plugin.commands.length} cmd`));
            if (plugin.schedules.length) metaBadges.push(t(`${plugin.schedules.length} 个定时任务`, `${plugin.schedules.length} schedule`));
            if (plugin.mcpTools.length) metaBadges.push(t(`${plugin.mcpTools.length} 个 MCP 工具`, `${plugin.mcpTools.length} MCP`));
            if (plugin.settings.length) metaBadges.push(t(`${plugin.settings.length} 项设置`, `${plugin.settings.length} settings`));

            return (
              <section key={plugin.key} className="plugin-catalog-card" aria-label={plugin.name}>
                <button
                  type="button"
                  className="plugin-catalog-card__art"
                  onClick={() => setSelectedKey(plugin.key)}
                  aria-label={t(`查看 ${plugin.name} 详情`, `View ${plugin.name} details`)}
                >
                  <PluginCardArtwork pluginKey={plugin.key} language={language} />
                  <span className={`plugin-catalog-card__status plugin-catalog-card__status--${statusTone}`}>
                    {statusText}
                  </span>
                </button>

                <div className="plugin-catalog-card__body">
                  <div className="plugin-catalog-card__title-row">
                    <button
                      type="button"
                      className="plugin-catalog-card__title-btn"
                      onClick={() => setSelectedKey(plugin.key)}
                    >
                      <strong>{plugin.name}</strong>
                      {plugin.version ? <span className="plugin-catalog-card__ver">v{plugin.version}</span> : null}
                    </button>
                    <label className="plugin-catalog-card__switch settings-row--switch" title={t(`启用${plugin.name}`, `Enable ${plugin.name}`)}>
                      <input
                        type="checkbox"
                        role="switch"
                        aria-label={t(`启用${plugin.name}`, `Enable ${plugin.name}`)}
                        checked={plugin.enabled}
                        disabled={busy}
                        onChange={(event) => changePluginEnabled(plugin.key, event.currentTarget.checked)}
                      />
                    </label>
                  </div>

                  {plugin.description ? <p className="plugin-catalog-card__desc">{plugin.description}</p> : null}
                  {plugin.error ? <p className="plugin-catalog-card__err" role="alert">{t("无法运行：", "Cannot run: ")}{plugin.error}</p> : null}

                  {metaBadges.length > 0 ? (
                    <div className="plugin-catalog-card__meta">
                      {metaBadges.map((badge) => (
                        <span key={badge} className="plugin-catalog-card__tag">{badge}</span>
                      ))}
                    </div>
                  ) : null}
                </div>

                <div className="plugin-catalog-card__footer">
                  <span className="plugin-catalog-card__category">
                    <CategoryIcon category={cat} />
                    {cat === "appearance" ? t("外观", "Appearance") : t("工作流", "Workflow")}
                  </span>
                  <div className="plugin-catalog-card__actions">
                    {openPlugin && usable && plugin.enabled ? (
                      <button
                        type="button"
                        className="settings-button settings-button--small"
                        disabled={busy}
                        onClick={() => openPlugin()}
                      >
                        {isVoice ? t("打开语音助手", "Open Voice Assistant") : t("打开外观工作室", "Open Skin Studio")}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="settings-button settings-button--small"
                      aria-label={isVoice ? t("配置语音助手", "Configure Voice Assistant") : undefined}
                      onClick={() => setSelectedKey(plugin.key)}
                    >
                      {isVoice || plugin.settings.length > 0 ? t("配置", "Configure") : t("详情", "Details")}
                    </button>
                  </div>
                </div>
              </section>
            );
          })}
        </div>
      )}

      {enableThirdPartyInstall ? (
        <ThirdPartyPluginsSection
          language={language}
          invoke={invokeProp}
          onInstalledPluginsChange={() => {
            void refreshPlugins();
          }}
        />
      ) : null}

      {enableThirdPartyInstall ? (
        <PluginInstallDialog
          open={installDialogOpen}
          language={language}
          invoke={invokeProp}
          onClose={() => setInstallDialogOpen(false)}
          onInstalled={({ pluginId }) => {
            void refreshPlugins();
            if (pluginId) {
              setPageNotice(t(`已安装插件：${pluginId}`, `Installed plugin: ${pluginId}`));
            }
          }}
        />
      ) : null}
    </div>
  );
}

interface PluginDetailHeaderProps {
  language: Language;
  plugin: PluginSummary;
  busy: boolean;
  onBack?(): void;
  onToggle(enabled: boolean): void;
}

function PluginDetailHeader({ language, plugin, busy, onBack, onToggle, children }: PluginDetailHeaderProps & { children?: ReactNode }): React.JSX.Element {
  const t = (zh: string, en: string): string => (language === "en" ? en : zh);
  return (
    <>
      {onBack ? (
        <div className="plugin-detail__nav">
          <button type="button" className="plugin-detail__back" onClick={onBack}>
            <svg aria-hidden="true" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M19 12H5m6-6-6 6 6 6" />
            </svg>
            {t("返回插件列表", "Back to plugins")}
          </button>
        </div>
      ) : null}

      <section className="plugin-detail__hero" aria-label={plugin.name}>
        <div className="plugin-detail__hero-art">
          <PluginCardArtwork pluginKey={plugin.key} language={language} compact />
        </div>
        <div className="plugin-detail__hero-info">
          <div className="plugin-detail__hero-top">
            <div>
              <h3 className="plugin-detail__title">
                {plugin.name}
                {plugin.version ? <small> v{plugin.version}</small> : null}
              </h3>
              {plugin.description ? <p className="plugin-detail__desc">{plugin.description}</p> : null}
            </div>
            <label className="plugin-detail__enable settings-row--switch">
              <span>{t("启用", "Enabled")}</span>
              <input
                type="checkbox"
                role="switch"
                aria-label={t(`启用${plugin.name}`, `Enable ${plugin.name}`)}
                checked={plugin.enabled}
                disabled={busy}
                onChange={(event) => onToggle(event.currentTarget.checked)}
              />
            </label>
          </div>
          {children}
        </div>
      </section>
    </>
  );
}

function VoiceDetailView({
  error,
  onOpenVoice,
  ...headerProps
}: PluginDetailHeaderProps & { error: string; onOpenVoice?(): void }): React.JSX.Element {
  const { language, plugin, busy } = headerProps;
  return (
    <div className="plugin-detail">
      <PluginDetailHeader {...headerProps}>
        {plugin.enabled && onOpenVoice ? (
          <div className="settings-core__actions">
            <button type="button" className="settings-button settings-button--small" disabled={busy} onClick={() => onOpenVoice()}>
              {language === "en" ? "Open Voice Assistant" : "打开语音助手"}
            </button>
          </div>
        ) : null}
      </PluginDetailHeader>
      {error ? <p className="settings-core__status settings-core__status--error" role="alert">{error}</p> : null}
      <div className="plugin-detail__section">
        <VoiceRuntimePanel language={language} disabled={busy} />
      </div>
    </div>
  );
}

function PluginDetailView({
  language,
  plugin,
  hosts,
  busy,
  error,
  notice,
  onBack,
  onToggle,
  onAct,
  onOpenSkinStudio,
  onUninstall,
  invoke,
}: PluginDetailHeaderProps & {
  hosts: readonly HostSnapshot[];
  error: string;
  notice: string;
  onAct(work: () => Promise<PluginSummary[] | unknown>, done?: string): void;
  onOpenSkinStudio?(): void;
  onUninstall?(): void;
  invoke<T>(channel: string, payload?: unknown): Promise<T>;
}): React.JSX.Element {
  const t = (zh: string, en: string): string => (language === "en" ? en : zh);
  const state = (value: string): string => (language === "en" ? enStates[value] ?? value : runStates[value] ?? value);
  const time = (value?: string): string => (value ? new Date(value).toLocaleString(language === "en" ? "en-US" : "zh-CN", { hour12: false }) : "—");
  const usable = !plugin.error;

  return (
    <div className="plugin-detail">
      <PluginDetailHeader language={language} plugin={plugin} busy={busy} onBack={onBack} onToggle={onToggle}>
        {plugin.error ? (
          <p className="settings-core__status settings-core__status--error" role="alert">
            {t("无法运行：", "Cannot run: ")}{plugin.error}
          </p>
        ) : null}

        {usable && plugin.enabled ? (
          <div className="plugin-detail__worker-bar">
            <span className={`plugin-settings__state${plugin.workerState === "errored" ? " plugin-settings__state--error" : ""}`}>
              <i
                className={`plugin-detail__dot plugin-detail__dot--${plugin.workerState === "errored" ? "error" : plugin.workerState === "running" ? "ok" : "idle"}`}
                aria-hidden="true"
              />
              {t("后台程序：", "Worker: ")}
              {language === "en" ? enWorkers[plugin.workerState] : workerStates[plugin.workerState]}
              {plugin.workerError ? t(`（${plugin.workerError}）`, ` (${plugin.workerError})`) : ""}
            </span>
            <button
              type="button"
              className="settings-button settings-button--small"
              disabled={busy}
              onClick={() => onAct(() => invoke(pluginChannels.resetWorker, { key: plugin.key }), t("已重启后台程序", "Worker restarted"))}
            >
              {t("重启后台程序", "Restart worker")}
            </button>
          </div>
        ) : null}
      </PluginDetailHeader>

      {error ? <p className="settings-core__status settings-core__status--error" role="alert">{error}</p> : null}
      {notice && !error ? <p className="settings-core__status" role="status">{notice}</p> : null}

      {usable && plugin.enabled && plugin.commands.length > 0 ? (
        <section className="plugin-detail__group">
          <h4 className="plugin-detail__group-title">{t("命令", "Commands")}</h4>
          <div className="plugin-detail__card plugin-detail__card--padded">
            <div className="settings-core__actions">
              {plugin.commands.map((command) => (
                <button
                  key={command.id}
                  type="button"
                  className={`settings-button settings-button--small${plugin.key === SKIN_STUDIO_PLUGIN_KEY && command.id === "studio.open" ? " settings-button--primary" : ""}`}
                  disabled={busy}
                  onClick={() => {
                    if (plugin.key === SKIN_STUDIO_PLUGIN_KEY && command.id === "studio.open" && onOpenSkinStudio) {
                      onOpenSkinStudio();
                      return;
                    }
                    onAct(() => invoke(pluginChannels.invokeCommand, { key: plugin.key, commandId: command.id }), t(`已完成：${command.title}`, `Completed: ${command.title}`));
                  }}
                >
                  {command.title}
                </button>
              ))}
            </div>
          </div>
        </section>
      ) : null}

      {usable && plugin.settings.length > 0 ? (
        <section className="plugin-detail__group">
          <PluginSettingsForm
            language={language}
            plugin={plugin}
            hosts={hosts}
            busy={busy}
            onSave={(values) => onAct(() => invoke(pluginChannels.saveSettings, { key: plugin.key, values }), t("设置已保存", "Settings saved"))}
          />
        </section>
      ) : null}

      {usable && plugin.schedules.length > 0 ? (
        <section className="plugin-detail__group">
          <h4 className="plugin-detail__group-title">{t("定时任务", "Schedules")}</h4>
          <div className="plugin-detail__card">
            <ul className="plugin-settings__list plugin-settings__list--schedules">
              {plugin.schedules.map((schedule) => (
                <li key={schedule.id} className="plugin-detail__schedule-row">
                  <span className="plugin-detail__schedule-copy">
                    <strong>{schedule.title}</strong> · {t("上次 ", "Last ")}{time(schedule.lastRunAt)}
                    {schedule.lastState ? t(`（${state(schedule.lastState)}）`, ` (${state(schedule.lastState)})`) : ""}
                    {schedule.nextRunAt ? t(` · 下次 ${time(schedule.nextRunAt)}`, ` · Next ${time(schedule.nextRunAt)}`) : ""}
                    {schedule.lastError ? <span className="plugin-settings__state--error"> · {schedule.lastError}</span> : null}
                  </span>
                  {plugin.enabled ? (
                    <button
                      type="button"
                      className="settings-button settings-button--small"
                      disabled={busy}
                      onClick={() => onAct(() => invoke(pluginChannels.runSchedule, { key: plugin.key, scheduleId: schedule.id }), t(`已运行：${schedule.title}`, `Ran: ${schedule.title}`))}
                    >
                      {t("立即运行", "Run now")}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        </section>
      ) : null}

      {plugin.mcpTools.length > 0 || plugin.capabilities.length > 0 ? (
        <section className="plugin-detail__section plugin-detail__section--compact">
          {plugin.mcpTools.length > 0 ? (
            <SettingsDisclosure label={t(`提供给 Agent 的 MCP 工具（${plugin.mcpTools.length}）`, `MCP tools for Agents (${plugin.mcpTools.length})`)} defaultOpen>
              <ul className="plugin-settings__list plugin-settings__list--tools">
                {plugin.mcpTools.map((tool) => (
                  <li key={tool.name} className="plugin-settings__tool-item">
                    <code>{tool.name}</code>
                    <span className={`plugin-settings__tool-mode${tool.readOnly ? "" : " plugin-settings__tool-mode--write"}`}>
                      {" · "}{tool.readOnly ? t("只读", "Read-only") : t("会写入", "Writes data")}
                    </span>
                  </li>
                ))}
              </ul>
            </SettingsDisclosure>
          ) : null}
          {plugin.capabilities.length > 0 ? (
            <SettingsDisclosure label={t(`权限声明（${plugin.capabilities.length}）`, `Permissions (${plugin.capabilities.length})`)} defaultOpen>
              <ul className="plugin-settings__list plugin-settings__list--caps">
                {plugin.capabilities.map((kind) => (
                  <li key={kind} className="plugin-settings__cap-item">
                    {language === "en" ? enCapabilities[kind] : PLUGIN_CAPABILITY_LABELS[kind]}
                    {kind === "remote:read" && plugin.remotePaths.length ? (
                      <>
                        {t("：", ": ")}
                        {plugin.remotePaths.map((path) => <code key={path}> {path}</code>)}
                      </>
                    ) : null}
                  </li>
                ))}
              </ul>
            </SettingsDisclosure>
          ) : null}
        </section>
      ) : null}

      {onUninstall ? (
        <section className="plugin-detail__section">
          <div className="settings-core__actions">
            <button
              type="button"
              className="settings-button settings-button--small settings-button--danger"
              disabled={busy}
              onClick={onUninstall}
            >
              {t("卸载插件", "Uninstall plugin")}
            </button>
          </div>
        </section>
      ) : null}
    </div>
  );
}

function CategoryIcon({ category }: { category: PluginCategory }): React.JSX.Element {
  if (category === "appearance") {
    return (
      <svg aria-hidden="true" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="13.5" cy="6.5" r="1.25" fill="currentColor" stroke="none" />
        <circle cx="17.5" cy="10.5" r="1.25" fill="currentColor" stroke="none" />
        <circle cx="8.5" cy="7.5" r="1.25" fill="currentColor" stroke="none" />
        <circle cx="6.5" cy="12.5" r="1.25" fill="currentColor" stroke="none" />
        <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.9 0 1.6-.7 1.6-1.6 0-.4-.2-.8-.4-1.1-.3-.3-.4-.7-.4-1.1 0-.9.7-1.6 1.6-1.6H16c3.3 0 6-2.7 6-6 0-4.9-4.5-8.6-10-8.6Z" />
      </svg>
    );
  }
  if (category === "workflow") {
    return (
      <svg aria-hidden="true" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5z" />
        <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="3" width="7" height="7" rx="1.5" />
      <rect x="14" y="3" width="7" height="7" rx="1.5" />
      <rect x="3" y="14" width="7" height="7" rx="1.5" />
      <rect x="14" y="14" width="7" height="7" rx="1.5" />
    </svg>
  );
}

function PluginCardArtwork({ pluginKey, language, compact = false }: { pluginKey: string; language: Language; compact?: boolean }): React.JSX.Element {
  const zh = language === "zh-CN";
  if (pluginKey === VOICE_ASSISTANT_PLUGIN_KEY) {
    return (
      <div className={`plugin-art plugin-art--voice${compact ? " plugin-art--compact" : ""}`} aria-hidden="true">
        <div className="plugin-art__waveform">
          {[24, 42, 68, 92, 55, 76, 48, 30, 16].map((height, index) => (
            <span key={index} style={{ height: `${height}%` }} />
          ))}
        </div>
        {!compact ? <span className="plugin-art__pill">{zh ? "Codex · Gemini · 本地" : "Codex · Gemini · Local"}</span> : null}
      </div>
    );
  }
  if (pluginKey === SKIN_STUDIO_PLUGIN_KEY) {
    return (
      <div className={`plugin-art plugin-art--skin${compact ? " plugin-art--compact" : ""}`} aria-hidden="true">
        <div className="plugin-art__swatches">
          <span style={{ background: "linear-gradient(135deg, #f6b6d2, #5e2a4c)" }} />
          <span style={{ background: "linear-gradient(135deg, #7ef3c4, #143d34)" }} />
          <span style={{ background: "linear-gradient(135deg, #f3a45b, #4a2315)" }} />
          <span style={{ background: "linear-gradient(135deg, #98c7ff, #17273e)" }} />
        </div>
        {!compact ? <span className="plugin-art__caption">{zh ? "四季主题 · 动态壁纸 · 终端皮肤" : "Seasonal themes · Wallpapers · Terminal skin"}</span> : null}
      </div>
    );
  }
  return (
    <div className={`plugin-art plugin-art--knowledge${compact ? " plugin-art--compact" : ""}`} aria-hidden="true">
      <div className="plugin-art__nodes">
        <span className="plugin-art__pill">Wiki</span>
        <span className="plugin-art__pill">MCP</span>
        <span className="plugin-art__pill">Skills</span>
      </div>
      {!compact ? <span className="plugin-art__caption">{zh ? "跨主机对话收集 · 脱敏知识沉淀" : "Cross-host sessions · Redacted knowledge"}</span> : null}
    </div>
  );
}

function PluginSettingsForm({
  plugin,
  hosts,
  busy,
  onSave,
  language,
}: {
  language: Language;
  plugin: PluginSummary;
  hosts: readonly HostSnapshot[];
  busy: boolean;
  onSave(values: Record<string, unknown>): void;
}): React.JSX.Element {
  const t = (zh: string, en: string): string => (language === "en" ? en : zh);
  const [draft, setDraft] = useState<Record<string, unknown>>(plugin.settingValues);
  useEffect(() => setDraft(plugin.settingValues), [plugin.settingValues]);
  const set = (key: string, value: unknown): void => setDraft((current) => ({ ...current, [key]: value }));
  const changed = plugin.settings.some((setting) => JSON.stringify(draft[setting.key]) !== JSON.stringify(plugin.settingValues[setting.key]));
  return (
    <div className="plugin-settings__group">
      <h4 className="plugin-detail__group-title">{t("设置", "Settings")}</h4>
      <div className="plugin-detail__card plugin-settings__card">
        {plugin.settings.map((setting) => (
          <SettingField
            language={language}
            key={setting.key}
            setting={setting}
            value={draft[setting.key]}
            hosts={hosts}
            onChange={(value) => set(setting.key, value)}
          />
        ))}
        <div className="plugin-settings__footer">
          <div className="settings-core__actions">
            {changed ? (
              <button
                type="button"
                className="settings-button settings-button--small"
                disabled={busy}
                onClick={() => setDraft(plugin.settingValues)}
              >
                {t("还原", "Revert")}
              </button>
            ) : null}
            <button
              type="button"
              className="settings-button settings-button--small settings-button--primary"
              disabled={busy || !changed}
              onClick={() => onSave(normalized(plugin.settings, draft))}
            >
              {t("保存设置", "Save settings")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Lists typed one per line lose their blank lines before saving. */
function normalized(settings: readonly PluginSetting[], draft: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(settings.map((setting) => {
    const value = draft[setting.key];
    if (setting.type === "stringList" && Array.isArray(value)) return [setting.key, value.map((item) => String(item).trim()).filter(Boolean)];
    return [setting.key, value];
  }));
}

function SettingField({
  setting,
  value,
  hosts,
  onChange,
  language,
}: {
  language: Language;
  setting: PluginSetting;
  value: unknown;
  hosts: readonly HostSnapshot[];
  onChange(value: unknown): void;
}): React.JSX.Element {
  const t = (zh: string, en: string): string => (language === "en" ? en : zh);
  const hint = setting.description ? <small>{setting.description}</small> : null;
  switch (setting.type) {
    case "boolean":
      return (
        <label className="plugin-setting-row plugin-setting-row--switch settings-row--switch">
          <span className="plugin-setting-row__copy">
            <strong>{setting.title}</strong>
            {hint}
          </span>
          <input type="checkbox" role="switch" aria-label={setting.title} checked={value === true} onChange={(event) => onChange(event.target.checked)} />
        </label>
      );
    case "number":
      return (
        <label className="plugin-setting-row plugin-setting-row--number">
          <span className="plugin-setting-row__copy">
            <span>{setting.title}</span>
            {hint}
          </span>
          <span className="plugin-setting-row__number">
            <input
              type="number"
              aria-label={setting.title}
              min={setting.minimum}
              max={setting.maximum}
              value={typeof value === "number" ? value : ""}
              onChange={(event) => onChange(event.target.value === "" ? undefined : Number(event.target.value))}
            />
          </span>
        </label>
      );
    case "string":
      return (
        <label className="plugin-setting-row plugin-setting-row--stack">
          <span className="plugin-setting-row__label">{setting.title}</span>
          <input
            type="text"
            className="plugin-setting-row__input"
            aria-label={setting.title}
            placeholder={setting.placeholder}
            maxLength={setting.maxLength}
            value={typeof value === "string" ? value : ""}
            onChange={(event) => onChange(event.target.value)}
          />
          {hint}
        </label>
      );
    case "stringList":
      return (
        <label className="plugin-setting-row plugin-setting-row--stack">
          <span className="plugin-setting-row__label">{setting.title}</span>
          <textarea
            className="plugin-settings__textarea"
            aria-label={setting.title}
            spellCheck={false}
            value={Array.isArray(value) ? value.join("\n") : ""}
            onChange={(event) => onChange(event.target.value.split("\n"))}
          />
          {hint}
        </label>
      );
    case "hostList": {
      const picked = new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
      const known = new Set(hosts.map((entry) => entry.host.id));
      const toggle = (hostId: string, on: boolean): void => {
        const next = new Set(picked);
        if (on) next.add(hostId); else next.delete(hostId);
        onChange([...next]);
      };
      return (
        <fieldset className="plugin-setting-row plugin-setting-row--stack plugin-settings__hosts">
          <span className="plugin-setting-row__label">{setting.title}</span>
          <div className="plugin-settings__host-list">
            {hosts.length ? hosts.map((entry) => (
              <label key={entry.host.id} className="plugin-settings__host-item">
                <input type="checkbox" checked={picked.has(entry.host.id)} onChange={(event) => toggle(entry.host.id, event.target.checked)} />
                <span>{entry.host.displayName}</span>
              </label>
            )) : <small className="plugin-settings__host-empty">{t("还没有添加主机。", "No computers added yet.")}</small>}
            {[...picked].filter((hostId) => !known.has(hostId)).map((hostId) => (
              <label key={hostId} className="plugin-settings__host-item">
                <input type="checkbox" checked onChange={() => toggle(hostId, false)} />
                <span>{t(`已删除的主机（${hostId}）`, `Deleted computer (${hostId})`)}</span>
              </label>
            ))}
          </div>
          {hint}
        </fieldset>
      );
    }
  }
}
