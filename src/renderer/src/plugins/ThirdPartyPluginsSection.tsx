import { useEffect, useId, useState } from "react";
import { ipcChannels, type Language } from "../../../shared/contracts";
import type { PluginCapabilityKind } from "../../../shared/plugins/plugin-capabilities";
import {
  pluginInstallChannels,
  type InstalledThirdPartyPlugin,
  type PluginPermissionReview,
  type ThirdPartyPluginSource,
} from "../../../shared/plugins/plugin-install-channels";
import type { PluginCapability } from "../../../shared/plugins/plugin-manifest";
import {
  PluginConsentDialog,
  formatSourceSummary,
  truncateSha256,
} from "./PluginConsentDialog";

export type ThirdPartyPluginInvoke = <T = unknown>(channel: string, payload?: unknown) => Promise<T>;

export interface ThirdPartyPluginsSectionProps {
  language?: Language;
  invoke?: ThirdPartyPluginInvoke;
  /** Optional native folder picker override; defaults to `ipcChannels.localDirectoryPick`. */
  onPickLocalDirectory?(): Promise<string | null>;
  /** Called whenever the installed third-party plugins list changes. */
  onInstalledPluginsChange?(plugins: InstalledThirdPartyPlugin[]): void;
}

type SourceKind = ThirdPartyPluginSource["kind"];

const copy = {
  "zh-CN": {
    sectionTitle: "第三方插件 (@elo/plugin-sdk)",
    sectionSubtitle: "从本地文件夹或 Git 仓库安装第三方插件；安装前必须检查 SHA-256 与权限声明。",
    sourceModeAria: "插件来源类型",
    localFolderTab: "本地文件夹",
    gitUrlTab: "Git URL",
    localPathLabel: "本地目录路径",
    localPathPlaceholder: "/Users/you/plugins/my-plugin",
    browse: "浏览…",
    gitUrlLabel: "Git 仓库地址",
    gitUrlPlaceholder: "https://github.com/org/elo-plugin.git 或 git@github.com:org/elo-plugin.git",
    gitRefLabel: "分支 / 标签 / 提交（可选）",
    gitRefPlaceholder: "main / v1.0.0 / commit SHA",
    inspect: "检查",
    inspecting: "正在检查…",
    localPathRequired: "请输入本地插件目录路径。",
    gitUrlRequired: "请输入 Git 仓库地址。",
    gitUrlInvalid: "Git 地址必须以 https://、ssh:// 或 git@ 开头。",
    unavailable: "当前环境不支持第三方插件安装接口。",
    installedHeading: "已安装的第三方插件",
    emptyInstalled: "暂未安装第三方插件。",
    loading: "正在读取已安装插件…",
    sourceLocalBadge: "local-dir",
    sourceGitBadge: "git-url",
    enabledLabel: (name: string) => `启用第三方插件 ${name}`,
    enabledState: "已启用",
    disabledState: "已停用",
    reviewPermissions: "审查权限",
    uninstall: "卸载",
    confirmUninstall: "确认卸载",
    cancelUninstall: "取消",
    confirmUninstallPrompt: (name: string) => `确认卸载「${name}」？`,
    capabilitiesCount: (count: number) => `${count} 项权限`,
    copiedHash: "已复制 SHA-256",
    installedNotice: (name: string) => `已安装插件：${name}`,
    consentUpdatedNotice: (name: string) => `已更新插件权限：${name}`,
    uninstalledNotice: (name: string) => `已卸载插件：${name}`,
  },
  en: {
    sectionTitle: "Third-Party Plugins (@elo/plugin-sdk)",
    sectionSubtitle: "Install plugins from a local folder or Git URL with explicit SHA-256 and permission review.",
    sourceModeAria: "Plugin source kind",
    localFolderTab: "Local Folder",
    gitUrlTab: "Git URL",
    localPathLabel: "Local folder path",
    localPathPlaceholder: "/Users/you/plugins/my-plugin",
    browse: "Browse…",
    gitUrlLabel: "Git URL",
    gitUrlPlaceholder: "https://github.com/org/elo-plugin.git or git@github.com:org/elo-plugin.git",
    gitRefLabel: "Ref / branch / tag (optional)",
    gitRefPlaceholder: "main / v1.0.0 / commit SHA",
    inspect: "Inspect",
    inspecting: "Inspecting…",
    localPathRequired: "Enter a local plugin folder path first.",
    gitUrlRequired: "Enter a Git repository URL first.",
    gitUrlInvalid: "Git URL must start with https://, ssh://, or git@.",
    unavailable: "Third-party plugin installer is unavailable in this environment.",
    installedHeading: "Installed Third-Party Plugins",
    emptyInstalled: "No third-party plugins installed yet.",
    loading: "Loading installed plugins…",
    sourceLocalBadge: "local-dir",
    sourceGitBadge: "git-url",
    enabledLabel: (name: string) => `Enable third-party plugin ${name}`,
    enabledState: "Enabled",
    disabledState: "Disabled",
    reviewPermissions: "Review Permissions",
    uninstall: "Uninstall",
    confirmUninstall: "Confirm Uninstall",
    cancelUninstall: "Cancel",
    confirmUninstallPrompt: (name: string) => `Uninstall “${name}”?`,
    capabilitiesCount: (count: number) => `${count} ${count === 1 ? "capability" : "capabilities"}`,
    copiedHash: "Copied SHA-256",
    installedNotice: (name: string) => `Installed plugin: ${name}`,
    consentUpdatedNotice: (name: string) => `Updated permissions for ${name}`,
    uninstalledNotice: (name: string) => `Uninstalled plugin: ${name}`,
  },
} as const;

const bridgeInvoke: ThirdPartyPluginInvoke = async (channel, payload) => window.moshi.invoke(channel, payload);

function resolveInvoke(invoke?: ThirdPartyPluginInvoke): ThirdPartyPluginInvoke | undefined {
  if (invoke) return invoke;
  if (typeof window !== "undefined" && typeof window.moshi?.invoke === "function") {
    return bridgeInvoke;
  }
  return undefined;
}

function errorMessage(reason: unknown): string {
  const raw = reason instanceof Error ? reason.message : String(reason);
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
}

function isSupportedGitUrl(url: string): boolean {
  return url.startsWith("https://") || url.startsWith("ssh://") || url.startsWith("git@");
}

/** Third-party plugin installer bar + permission consent flow + installed plugin manager. */
export function ThirdPartyPluginsSection({
  language = "zh-CN",
  invoke: invokeProp,
  onPickLocalDirectory,
  onInstalledPluginsChange,
}: ThirdPartyPluginsSectionProps): React.JSX.Element {
  const c = copy[language === "en" ? "en" : "zh-CN"];
  const caller = resolveInvoke(invokeProp);
  const localInputId = useId();
  const gitUrlInputId = useId();
  const gitRefInputId = useId();

  const [sourceKind, setSourceKind] = useState<SourceKind>("local-dir");
  const [localPath, setLocalPath] = useState("");
  const [gitUrl, setGitUrl] = useState("");
  const [gitRef, setGitRef] = useState("");
  const [inspecting, setInspecting] = useState(false);
  const [loadingInstalled, setLoadingInstalled] = useState(false);
  const [installed, setInstalled] = useState<InstalledThirdPartyPlugin[]>([]);
  const [declaredByKey, setDeclaredByKey] = useState<Record<string, PluginCapability[]>>({});
  const [pendingInstall, setPendingInstall] = useState<{
    source: ThirdPartyPluginSource;
    review: PluginPermissionReview;
  } | null>(null);
  const [reviewingPlugin, setReviewingPlugin] = useState<InstalledThirdPartyPlugin | null>(null);
  const [dialogSubmitting, setDialogSubmitting] = useState(false);
  const [dialogError, setDialogError] = useState("");
  const [busyPluginKey, setBusyPluginKey] = useState<string | null>(null);
  const [confirmUninstallKey, setConfirmUninstallKey] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (!caller) return;
    let active = true;
    setLoadingInstalled(true);
    void caller<InstalledThirdPartyPlugin[] | undefined>(pluginInstallChannels.listInstalled)
      .then((list) => {
        if (!active) return;
        if (Array.isArray(list)) {
          setInstalled(list);
          onInstalledPluginsChange?.(list);
        }
      })
      .catch((reason: unknown) => {
        if (!active) return;
        setError(errorMessage(reason));
      })
      .finally(() => {
        if (active) setLoadingInstalled(false);
      });
    return () => { active = false; };
  }, [caller]);

  const updateInstalledList = (updater: (current: InstalledThirdPartyPlugin[]) => InstalledThirdPartyPlugin[]): void => {
    setInstalled((current) => {
      const next = updater(current);
      onInstalledPluginsChange?.(next);
      return next;
    });
  };

  const handleBrowseLocalFolder = async (): Promise<void> => {
    setError("");
    try {
      const picked = onPickLocalDirectory
        ? await onPickLocalDirectory()
        : caller
          ? await caller<string | null>(ipcChannels.localDirectoryPick, localPath.trim() ? { defaultPath: localPath.trim() } : undefined)
          : null;
      if (typeof picked === "string" && picked.trim()) {
        setLocalPath(picked.trim());
      }
    } catch (reason) {
      setError(errorMessage(reason));
    }
  };

  const handleInspect = async (): Promise<void> => {
    setError("");
    setNotice("");
    setDialogError("");
    if (!caller) {
      setError(c.unavailable);
      return;
    }

    let source: ThirdPartyPluginSource;
    if (sourceKind === "local-dir") {
      const trimmed = localPath.trim();
      if (!trimmed) {
        setError(c.localPathRequired);
        return;
      }
      source = { kind: "local-dir", path: trimmed };
    } else {
      const trimmedUrl = gitUrl.trim();
      if (!trimmedUrl) {
        setError(c.gitUrlRequired);
        return;
      }
      if (!isSupportedGitUrl(trimmedUrl)) {
        setError(c.gitUrlInvalid);
        return;
      }
      const trimmedRef = gitRef.trim();
      source = trimmedRef
        ? { kind: "git-url", url: trimmedUrl, ref: trimmedRef }
        : { kind: "git-url", url: trimmedUrl };
    }

    setInspecting(true);
    try {
      const review = await caller<PluginPermissionReview>(pluginInstallChannels.inspectSource, source);
      setPendingInstall({ source, review });
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setInspecting(false);
    }
  };

  const handleApproveInstall = async (consentedCapabilities: PluginCapabilityKind[]): Promise<void> => {
    if (!caller || !pendingInstall) return;
    setDialogSubmitting(true);
    setDialogError("");
    try {
      const created = await caller<InstalledThirdPartyPlugin>(pluginInstallChannels.install, {
        source: pendingInstall.source,
        sha256: pendingInstall.review.sha256,
        consentedCapabilities,
      });
      setDeclaredByKey((prev) => ({
        ...prev,
        [created.pluginKey]: pendingInstall.review.declaredCapabilities,
      }));
      updateInstalledList((current) => [
        ...current.filter((item) => item.pluginKey !== created.pluginKey),
        created,
      ]);
      setPendingInstall(null);
      setLocalPath("");
      setGitUrl("");
      setGitRef("");
      setNotice(c.installedNotice(created.name));
    } catch (reason) {
      setDialogError(errorMessage(reason));
    } finally {
      setDialogSubmitting(false);
    }
  };

  const handleToggleEnabled = async (plugin: InstalledThirdPartyPlugin, enabled: boolean): Promise<void> => {
    if (!caller) return;
    setError("");
    setNotice("");
    setBusyPluginKey(plugin.pluginKey);
    try {
      const updated = await caller<InstalledThirdPartyPlugin>(pluginInstallChannels.setEnabled, {
        pluginKey: plugin.pluginKey,
        enabled,
      });
      updateInstalledList((current) =>
        current.map((item) => (item.pluginKey === updated.pluginKey ? updated : item)),
      );
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusyPluginKey(null);
    }
  };

  const handleUpdateConsent = async (capabilities: PluginCapabilityKind[]): Promise<void> => {
    if (!caller || !reviewingPlugin) return;
    setDialogSubmitting(true);
    setDialogError("");
    try {
      const updated = await caller<InstalledThirdPartyPlugin>(pluginInstallChannels.updateConsent, {
        pluginKey: reviewingPlugin.pluginKey,
        capabilities,
      });
      updateInstalledList((current) =>
        current.map((item) => (item.pluginKey === updated.pluginKey ? updated : item)),
      );
      setReviewingPlugin(null);
      setNotice(c.consentUpdatedNotice(updated.name));
    } catch (reason) {
      setDialogError(errorMessage(reason));
    } finally {
      setDialogSubmitting(false);
    }
  };

  const handleConfirmUninstall = async (plugin: InstalledThirdPartyPlugin): Promise<void> => {
    if (!caller) return;
    setError("");
    setNotice("");
    setBusyPluginKey(plugin.pluginKey);
    try {
      await caller<void>(pluginInstallChannels.uninstall, { pluginKey: plugin.pluginKey });
      updateInstalledList((current) => current.filter((item) => item.pluginKey !== plugin.pluginKey));
      setConfirmUninstallKey(null);
      setNotice(c.uninstalledNotice(plugin.name));
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusyPluginKey(null);
    }
  };

  const handleCopySha = async (hash: string): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(hash);
      setNotice(c.copiedHash);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  return (
    <section className="third-party-plugins" aria-label={c.sectionTitle}>
      <header className="third-party-plugins__header">
        <div>
          <h3>{c.sectionTitle}</h3>
          <p>{c.sectionSubtitle}</p>
        </div>
        <div className="third-party-plugins__tabs" role="tablist" aria-label={c.sourceModeAria}>
          <button
            type="button"
            role="tab"
            aria-selected={sourceKind === "local-dir"}
            className={`third-party-plugins__tab${sourceKind === "local-dir" ? " third-party-plugins__tab--active" : ""}`}
            onClick={() => {
              setSourceKind("local-dir");
              setError("");
            }}
          >
            {c.localFolderTab}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sourceKind === "git-url"}
            className={`third-party-plugins__tab${sourceKind === "git-url" ? " third-party-plugins__tab--active" : ""}`}
            onClick={() => {
              setSourceKind("git-url");
              setError("");
            }}
          >
            {c.gitUrlTab}
          </button>
        </div>
      </header>

      <div className="third-party-plugins__card">
        <form
          className="third-party-plugins__install-bar"
          onSubmit={(event) => {
            event.preventDefault();
            void handleInspect();
          }}
        >
          {sourceKind === "local-dir" ? (
            <div className="third-party-plugins__input-group">
              <label htmlFor={localInputId} className="third-party-plugins__field">
                <span>{c.localPathLabel}</span>
                <input
                  id={localInputId}
                  type="text"
                  value={localPath}
                  disabled={inspecting}
                  placeholder={c.localPathPlaceholder}
                  onChange={(event) => setLocalPath(event.currentTarget.value)}
                />
              </label>
              <button
                type="button"
                className="settings-button settings-button--small"
                disabled={inspecting || (!onPickLocalDirectory && !caller)}
                onClick={() => void handleBrowseLocalFolder()}
              >
                {c.browse}
              </button>
              <button
                type="submit"
                className="settings-button settings-button--small"
                disabled={inspecting || !caller}
              >
                {inspecting ? c.inspecting : c.inspect}
              </button>
            </div>
          ) : (
            <div className="third-party-plugins__git-grid">
              <label htmlFor={gitUrlInputId} className="third-party-plugins__field">
                <span>{c.gitUrlLabel}</span>
                <input
                  id={gitUrlInputId}
                  type="text"
                  value={gitUrl}
                  disabled={inspecting}
                  placeholder={c.gitUrlPlaceholder}
                  onChange={(event) => setGitUrl(event.currentTarget.value)}
                />
              </label>
              <label htmlFor={gitRefInputId} className="third-party-plugins__field third-party-plugins__field--ref">
                <span>{c.gitRefLabel}</span>
                <input
                  id={gitRefInputId}
                  type="text"
                  value={gitRef}
                  disabled={inspecting}
                  placeholder={c.gitRefPlaceholder}
                  onChange={(event) => setGitRef(event.currentTarget.value)}
                />
              </label>
              <button
                type="submit"
                className="settings-button settings-button--small third-party-plugins__inspect-btn"
                disabled={inspecting || !caller}
              >
                {inspecting ? c.inspecting : c.inspect}
              </button>
            </div>
          )}
        </form>

        {error ? (
          <p className="third-party-plugins__feedback settings-core__status settings-core__status--error" role="alert">
            {error}
          </p>
        ) : null}
        {notice && !error ? (
          <p className="third-party-plugins__feedback settings-core__status" role="status">
            {notice}
          </p>
        ) : null}

        <div className="third-party-plugins__list-wrap">
          <h4 className="third-party-plugins__list-title">{c.installedHeading}</h4>
          {loadingInstalled ? (
            <p className="third-party-plugins__empty">{c.loading}</p>
          ) : installed.length === 0 ? (
            <p className="third-party-plugins__empty">{c.emptyInstalled}</p>
          ) : (
            <ul className="third-party-plugins__list">
              {installed.map((plugin) => {
                const busy = busyPluginKey === plugin.pluginKey;
                const confirmingUninstall = confirmUninstallKey === plugin.pluginKey;
                return (
                  <li key={plugin.pluginKey} className="third-party-plugins__item">
                    <div className="third-party-plugins__item-main">
                      <div className="third-party-plugins__item-top">
                        <div className="third-party-plugins__identity">
                          <strong>{plugin.name}</strong>
                          <span className="plugin-catalog-card__ver">v{plugin.version}</span>
                          <span className="third-party-plugins__publisher">{plugin.publisher}</span>
                          <code className="third-party-plugins__key">{plugin.pluginKey}</code>
                        </div>
                        <label className="plugin-catalog-card__switch settings-row--switch">
                          <input
                            type="checkbox"
                            role="switch"
                            aria-label={c.enabledLabel(plugin.name)}
                            checked={plugin.enabled}
                            disabled={busy}
                            onChange={(event) => void handleToggleEnabled(plugin, event.currentTarget.checked)}
                          />
                        </label>
                      </div>

                      <div className="third-party-plugins__pills">
                        <span
                          className={`third-party-plugins__badge third-party-plugins__badge--${plugin.source.kind}`}
                          title={formatSourceSummary(plugin.source)}
                        >
                          {plugin.source.kind === "local-dir" ? c.sourceLocalBadge : c.sourceGitBadge}
                        </span>
                        <button
                          type="button"
                          className="third-party-plugins__sha-pill"
                          title={plugin.sha256}
                          onClick={() => void handleCopySha(plugin.sha256)}
                        >
                          sha256:{truncateSha256(plugin.sha256)}
                        </button>
                        <span className="third-party-plugins__cap-pill">
                          {c.capabilitiesCount(plugin.consentedCapabilities.length)}
                        </span>
                        <span className={`third-party-plugins__state${plugin.enabled ? " third-party-plugins__state--on" : ""}`}>
                          {plugin.enabled ? c.enabledState : c.disabledState}
                        </span>
                      </div>
                    </div>

                    <div className="third-party-plugins__item-actions">
                      <button
                        type="button"
                        className="settings-button settings-button--small"
                        disabled={busy}
                        onClick={() => {
                          setDialogError("");
                          setReviewingPlugin(plugin);
                        }}
                      >
                        {c.reviewPermissions}
                      </button>

                      {confirmingUninstall ? (
                        <div className="third-party-plugins__confirm-group" role="group" aria-label={c.confirmUninstallPrompt(plugin.name)}>
                          <span className="third-party-plugins__confirm-text">
                            {c.confirmUninstallPrompt(plugin.name)}
                          </span>
                          <button
                            type="button"
                            className="settings-button settings-button--small settings-button--danger"
                            disabled={busy}
                            onClick={() => void handleConfirmUninstall(plugin)}
                          >
                            {c.confirmUninstall}
                          </button>
                          <button
                            type="button"
                            className="settings-button settings-button--small"
                            disabled={busy}
                            onClick={() => setConfirmUninstallKey(null)}
                          >
                            {c.cancelUninstall}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="settings-button settings-button--small settings-button--danger"
                          disabled={busy}
                          onClick={() => setConfirmUninstallKey(plugin.pluginKey)}
                        >
                          {c.uninstall}
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      {pendingInstall ? (
        <PluginConsentDialog
          mode="install"
          open
          language={language}
          source={pendingInstall.source}
          review={pendingInstall.review}
          submitting={dialogSubmitting}
          error={dialogError}
          onClose={() => {
            if (!dialogSubmitting) {
              setPendingInstall(null);
              setDialogError("");
            }
          }}
          onApprove={handleApproveInstall}
        />
      ) : null}

      {reviewingPlugin ? (
        <PluginConsentDialog
          mode="update-consent"
          open
          language={language}
          plugin={reviewingPlugin}
          declaredCapabilities={declaredByKey[reviewingPlugin.pluginKey]}
          submitting={dialogSubmitting}
          error={dialogError}
          onClose={() => {
            if (!dialogSubmitting) {
              setReviewingPlugin(null);
              setDialogError("");
            }
          }}
          onApprove={handleUpdateConsent}
        />
      ) : null}
    </section>
  );
}
