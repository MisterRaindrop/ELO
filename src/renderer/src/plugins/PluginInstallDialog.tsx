import { useEffect, useId, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { t } from "../../../shared/i18n";
import { PLUGIN_CAPABILITY_LABELS } from "../../../shared/plugins/plugin-capabilities";

export interface PluginPreviewCapability {
  kind: string;
  detail?: string;
}

export interface PluginPreviewManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  capabilities: PluginPreviewCapability[];
}

export interface PluginPreviewInstallResult {
  ok: boolean;
  error?: string;
  manifest?: PluginPreviewManifest;
}

export interface PluginInstallResult {
  ok: boolean;
  pluginId?: string;
  installDir?: string;
  error?: string;
}

export type PluginInstallInvoke = <T>(channel: string, payload?: unknown) => Promise<T>;

export interface PluginInstallDialogProps {
  open: boolean;
  language: Language;
  invoke?: PluginInstallInvoke;
  onClose(): void;
  onInstalled?(result: { pluginId?: string; installDir?: string }): void;
}

const PLUGIN_INSTALL_CHANNELS = {
  preview: "plugins:previewInstall",
  install: "plugins:install",
} as const;

const enCapabilities: Record<string, string> = {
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

const bridgeInvoke: PluginInstallInvoke = async (channel, payload) => window.moshi.invoke(channel, payload);

function resolveInvoke(invoke?: PluginInstallInvoke): PluginInstallInvoke | undefined {
  if (invoke) return invoke;
  if (typeof window !== "undefined" && typeof window.moshi?.invoke === "function") {
    return bridgeInvoke;
  }
  return undefined;
}

function errorText(reason: unknown): string {
  const raw = reason instanceof Error ? reason.message : String(reason);
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
}

function capabilityLabel(language: Language, kind: string): string {
  if (language === "en") {
    return enCapabilities[kind] ?? kind;
  }
  return (PLUGIN_CAPABILITY_LABELS as Record<string, string>)[kind] ?? kind;
}

const copy = {
  "zh-CN": {
    eyebrow: "第三方插件",
    title: "安装第三方插件",
    closeAria: "关闭安装对话框",
    sourceLabel: "插件目录路径",
    sourcePlaceholder: "插件目录路径，例如 /Users/you/plugins/my-plugin",
    inspect: "检查清单与权限",
    inspecting: "正在检查…",
    pathRequired: "请先输入插件目录路径。",
    unavailable: "当前环境暂不支持第三方插件安装。",
    manifestTitle: "插件信息",
    pluginId: "插件 ID",
    permissionsTitle: "请求的权限",
    permissionsRequiredNotice: "以下全部权限均为该插件运行所必需，需全部勾选后方可安装。",
    permissionsMissingHint: "请先勾选上方全部必需权限后再安装。",
    noPermissions: "此插件未请求任何特殊系统权限。",
    consentLabel: "我已核对上述权限声明，并信任此第三方插件的代码来源。",
    approveAndInstall: "批准权限并安装",
    installing: "正在安装…",
    installedTitle: "安装成功",
    installedMessage: (id: string, dir?: string) =>
      dir ? `插件「${id}」已安装到 ${dir}。` : `插件「${id}」已完成安装。`,
    previewFailed: "无法读取插件清单。",
    installFailed: "安装插件失败。",
  },
  en: {
    eyebrow: "Third-party plugin",
    title: "Install third-party plugin",
    closeAria: "Close install dialog",
    sourceLabel: "Plugin directory path",
    sourcePlaceholder: "Plugin directory path, e.g. /Users/you/plugins/my-plugin",
    inspect: "Inspect manifest & permissions",
    inspecting: "Inspecting…",
    pathRequired: "Enter a plugin directory path first.",
    unavailable: "Third-party plugin installation is unavailable in this environment.",
    manifestTitle: "Plugin details",
    pluginId: "Plugin ID",
    permissionsTitle: "Requested permissions",
    permissionsRequiredNotice: "All permissions listed below are required for this plugin to run; every permission must be checked before installing.",
    permissionsMissingHint: "Check all required permissions above before installing.",
    noPermissions: "This plugin does not request any special permissions.",
    consentLabel: "I have reviewed these requested permissions and trust this third-party plugin source.",
    approveAndInstall: "Approve & install",
    installing: "Installing…",
    installedTitle: "Plugin installed",
    installedMessage: (id: string, dir?: string) =>
      dir ? `Installed “${id}” to ${dir}.` : `Installed “${id}”.`,
    previewFailed: "Could not inspect plugin manifest.",
    installFailed: "Could not install plugin.",
  },
} as const;

/** Modal dialog for inspecting a third-party plugin manifest and granting explicit capability consent. */
export function PluginInstallDialog({
  open,
  language,
  invoke,
  onClose,
  onInstalled,
}: PluginInstallDialogProps): React.JSX.Element | null {
  const c = copy[language];
  const caller = resolveInvoke(invoke);
  const titleId = useId();
  const sourceInputId = useId();
  const consentId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  const [sourcePath, setSourcePath] = useState("");
  const [inspecting, setInspecting] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [manifest, setManifest] = useState<PluginPreviewManifest | null>(null);
  const [approvedCapabilities, setApprovedCapabilities] = useState<string[]>([]);
  const [consentChecked, setConsentChecked] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [installedInfo, setInstalledInfo] = useState<{ pluginId: string; installDir?: string } | null>(null);

  useEffect(() => {
    if (!open) {
      setSourcePath("");
      setInspecting(false);
      setInstalling(false);
      setManifest(null);
      setApprovedCapabilities([]);
      setConsentChecked(false);
      setErrorMessage("");
      setInstalledInfo(null);
      return;
    }
    inputRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.isComposing) return;
      if (installing) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, installing, onClose]);

  if (!open) return null;

  const handleInspect = async (): Promise<void> => {
    const trimmed = sourcePath.trim();
    if (!trimmed) {
      setErrorMessage(c.pathRequired);
      setManifest(null);
      return;
    }
    if (!caller) {
      setErrorMessage(c.unavailable);
      setManifest(null);
      return;
    }
    setInspecting(true);
    setErrorMessage("");
    setManifest(null);
    setApprovedCapabilities([]);
    setConsentChecked(false);
    setInstalledInfo(null);

    try {
      const response = await caller<PluginPreviewInstallResult>(PLUGIN_INSTALL_CHANNELS.preview, {
        sourcePath: trimmed,
      });
      if (!response || !response.ok || !response.manifest) {
        setErrorMessage(response?.error || c.previewFailed);
        return;
      }
      setManifest(response.manifest);
      setApprovedCapabilities([...new Set(response.manifest.capabilities.map((cap) => cap.kind))]);
    } catch (reason) {
      setErrorMessage(errorText(reason));
    } finally {
      setInspecting(false);
    }
  };

  const toggleCapability = (kind: string, checked: boolean): void => {
    setApprovedCapabilities((prev) => {
      if (checked) return prev.includes(kind) ? prev : [...prev, kind];
      return prev.filter((item) => item !== kind);
    });
  };

  const requiredCapabilities = manifest ? [...new Set(manifest.capabilities.map((cap) => cap.kind))] : [];
  const allCapabilitiesApproved = requiredCapabilities.every((kind) => approvedCapabilities.includes(kind));

  const handleInstall = async (): Promise<void> => {
    if (!caller || !manifest || !allCapabilitiesApproved || !consentChecked) return;
    setInstalling(true);
    setErrorMessage("");
    try {
      const response = await caller<PluginInstallResult>(PLUGIN_INSTALL_CHANNELS.install, {
        sourcePath: sourcePath.trim(),
        approvedCapabilities: requiredCapabilities,
      });
      if (!response || !response.ok) {
        setErrorMessage(response?.error || c.installFailed);
        return;
      }
      const pluginId = response.pluginId ?? manifest.id;
      setInstalledInfo({ pluginId, installDir: response.installDir });
      onInstalled?.({ pluginId, installDir: response.installDir });
    } catch (reason) {
      setErrorMessage(errorText(reason));
    } finally {
      setInstalling(false);
    }
  };

  const canInstall = Boolean(manifest) && allCapabilitiesApproved && consentChecked && !installing && !inspecting && Boolean(caller);

  return (
    <div
      className="dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !installing) onClose();
      }}
    >
      <div
        className="dialog-card phase2-plugin-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <header>
          <div>
            <span>{c.eyebrow}</span>
            <h2 id={titleId}>{c.title}</h2>
          </div>
          <button
            type="button"
            aria-label={c.closeAria}
            disabled={installing}
            onClick={onClose}
          >
            ×
          </button>
        </header>

        <form
          className="phase2-plugin-dialog__form"
          onSubmit={(event) => {
            event.preventDefault();
            void handleInspect();
          }}
        >
          <div className="phase2-field">
            <label htmlFor={sourceInputId}>{c.sourceLabel}</label>
            <div className="phase2-contract-bar">
              <input
                ref={inputRef}
                id={sourceInputId}
                type="text"
                value={sourcePath}
                disabled={inspecting || installing}
                placeholder={c.sourcePlaceholder}
                onChange={(event) => {
                  setSourcePath(event.currentTarget.value);
                  if (manifest) {
                    setManifest(null);
                    setConsentChecked(false);
                  }
                }}
              />
              <button
                type="submit"
                className="button-secondary"
                disabled={inspecting || installing || !caller}
              >
                {inspecting ? c.inspecting : c.inspect}
              </button>
            </div>
          </div>
        </form>

        {!caller ? (
          <p className="dialog-warning" role="status">{c.unavailable}</p>
        ) : null}

        {errorMessage ? (
          <p className="dialog-error" role="alert">{errorMessage}</p>
        ) : null}

        {installedInfo ? (
          <div className="phase2-plugin-dialog__success" role="status">
            <strong>{c.installedTitle}</strong>
            <p>{c.installedMessage(installedInfo.pluginId, installedInfo.installDir)}</p>
          </div>
        ) : manifest ? (
          <div className="phase2-plugin-dialog__manifest">
            <div className="phase2-plugin-dialog__meta">
              <div className="phase2-plugin-dialog__meta-title">
                <strong>{manifest.name}</strong>
                <span className="settings-chip">v{manifest.version}</span>
                <code className="mono">{manifest.id}</code>
              </div>
              {manifest.description ? <p className="settings-hint">{manifest.description}</p> : null}
            </div>

            <div className="phase2-plugin-dialog__caps">
              <strong>{c.permissionsTitle}</strong>
              {manifest.capabilities.length === 0 ? (
                <p className="settings-hint">{c.noPermissions}</p>
              ) : (
                <>
                  <p className="settings-hint">{c.permissionsRequiredNotice}</p>
                  <ul className="phase2-plugin-dialog__cap-list">
                    {manifest.capabilities.map((cap, idx) => {
                      const checked = approvedCapabilities.includes(cap.kind);
                      return (
                        <li key={`${idx}-${cap.kind}`}>
                          <label className="phase2-checkbox-row">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={installing}
                              onChange={(event) => toggleCapability(cap.kind, event.currentTarget.checked)}
                            />
                            <span>
                              <strong>{capabilityLabel(language, cap.kind)}</strong>
                              <code className="mono phase2-cap-kind">{cap.kind}</code>
                              {cap.detail ? <small className="mono">{cap.detail}</small> : null}
                            </span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                  {!allCapabilitiesApproved ? (
                    <p className="dialog-warning" role="status">{c.permissionsMissingHint}</p>
                  ) : null}
                </>
              )}
            </div>

            <label htmlFor={consentId} className="phase2-checkbox-row phase2-consent-box">
              <input
                id={consentId}
                type="checkbox"
                checked={consentChecked}
                disabled={installing}
                onChange={(event) => setConsentChecked(event.currentTarget.checked)}
              />
              <span>{c.consentLabel}</span>
            </label>
          </div>
        ) : null}

        <footer>
          <button
            type="button"
            className="button-secondary"
            disabled={installing}
            onClick={onClose}
          >
            {installedInfo ? t(language, "app.close") : t(language, "app.cancel")}
          </button>
          {!installedInfo ? (
            <button
              type="button"
              className="button-primary"
              disabled={!canInstall}
              onClick={() => void handleInstall()}
            >
              {installing ? c.installing : c.approveAndInstall}
            </button>
          ) : null}
        </footer>
      </div>
    </div>
  );
}
