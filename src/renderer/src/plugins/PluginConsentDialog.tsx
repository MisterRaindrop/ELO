import { useEffect, useId, useState } from "react";
import type { Language } from "../../../shared/contracts";
import {
  PLUGIN_CAPABILITY_KINDS,
  PLUGIN_CAPABILITY_LABELS,
  type PluginCapabilityKind,
} from "../../../shared/plugins/plugin-capabilities";
import type {
  InstalledThirdPartyPlugin,
  PluginPermissionReview,
  ThirdPartyPluginSource,
} from "../../../shared/plugins/plugin-install-channels";
import type { PluginCapability } from "../../../shared/plugins/plugin-manifest";

const enCapabilityLabels: Record<PluginCapabilityKind, string> = {
  "hosts:read": "Read local and SSH hosts (no addresses or credentials)",
  "remote:read": "Read files on local or SSH hosts in declared paths",
  "agent:read": "Read agent session metadata",
  "storage:own": "Read and write the plugin's own data folder",
  "secrets:own": "Read and write the plugin's own Keychain secrets",
  "settings:own": "Read the plugin's own settings",
  "model:complete": "Send prompts to the configured model provider over the network",
  "notifications:show": "Show system notifications",
  "mcp:provide": "Expose MCP tools that agents can call",
};

const capabilityCategories: Record<PluginCapabilityKind, { zh: string; en: string; tag: string }> = {
  "hosts:read": { zh: "SSH / 主机", en: "SSH / Hosts", tag: "ssh" },
  "remote:read": { zh: "文件 / SSH", en: "Files / SSH", tag: "files" },
  "agent:read": { zh: "会话", en: "Sessions", tag: "agent" },
  "storage:own": { zh: "本地存储", en: "Storage", tag: "files" },
  "secrets:own": { zh: "密钥", en: "Secrets", tag: "secrets" },
  "settings:own": { zh: "设置", en: "Settings", tag: "settings" },
  "model:complete": { zh: "网络 / 模型", en: "Network / Model", tag: "network" },
  "notifications:show": { zh: "通知", en: "Notifications", tag: "notifications" },
  "mcp:provide": { zh: "MCP 工具", en: "MCP Tools", tag: "mcp" },
};

const copy = {
  "zh-CN": {
    installEyebrow: "第三方插件权限审批",
    installTitle: "确认插件权限并安装",
    reviewEyebrow: "已安装插件权限管理",
    reviewTitle: "审查插件权限",
    closeAria: "关闭权限对话框",
    publisher: "发布者",
    pluginKey: "插件标识",
    source: "来源",
    sha256: "SHA-256 校验值",
    copyHash: "复制哈希",
    copiedHash: "已复制",
    riskSummaryTitle: "风险提示",
    capabilitiesTitle: "权限清单",
    installRequiredHint: "必须逐项勾选全部声明权限后，才能批准安装（默认关闭）。",
    reviewHint: "取消勾选将撤销对应权限并重启或停用插件工作进程。",
    noCapabilities: "该插件未声明额外系统权限。",
    alreadyInstalled: "此插件已安装。如需重新安装，请先卸载现有版本。",
    missingConsentHint: "请先勾选上方全部必需权限后再批准安装。",
    pathsLabel: "声明路径：",
    cancel: "取消",
    approveAndInstall: "批准并安装",
    installing: "正在安装…",
    savePermissions: "保存权限",
    saving: "正在保存…",
    selectAll: "全部勾选",
  },
  en: {
    installEyebrow: "Third-Party Plugin Consent",
    installTitle: "Review Permissions & Install",
    reviewEyebrow: "Installed Plugin Permissions",
    reviewTitle: "Review Permissions",
    closeAria: "Close permission dialog",
    publisher: "Publisher",
    pluginKey: "Plugin key",
    source: "Source",
    sha256: "SHA-256",
    copyHash: "Copy hash",
    copiedHash: "Copied",
    riskSummaryTitle: "Risk summary",
    capabilitiesTitle: "Requested capabilities",
    installRequiredHint: "Every required capability must be explicitly checked before installing (fail-closed).",
    reviewHint: "Unchecking a capability revokes it for this plugin.",
    noCapabilities: "This plugin does not declare any additional capabilities.",
    alreadyInstalled: "This plugin is already installed. Uninstall the existing copy before reinstalling.",
    missingConsentHint: "Check every required capability above to enable installation.",
    pathsLabel: "Declared paths:",
    cancel: "Cancel",
    approveAndInstall: "Approve & Install",
    installing: "Installing…",
    savePermissions: "Save Permissions",
    saving: "Saving…",
    selectAll: "Check all",
  },
} as const;

export function truncateSha256(hash: string): string {
  if (hash.length <= 20) return hash;
  return `${hash.slice(0, 12)}…${hash.slice(-8)}`;
}

export function formatSourceSummary(source: ThirdPartyPluginSource): string {
  if (source.kind === "local-dir") return source.path;
  return source.ref ? `${source.url} (${source.ref})` : source.url;
}

export function capabilityDisplayLabel(kind: PluginCapabilityKind, language: Language): string {
  return language === "en" ? enCapabilityLabels[kind] : PLUGIN_CAPABILITY_LABELS[kind];
}

export type PluginConsentDialogProps =
  | {
      mode: "install";
      open: boolean;
      language?: Language;
      source: ThirdPartyPluginSource;
      review: PluginPermissionReview;
      submitting?: boolean;
      error?: string;
      onClose(): void;
      onApprove(consentedCapabilities: PluginCapabilityKind[]): void | Promise<void>;
    }
  | {
      mode: "update-consent";
      open: boolean;
      language?: Language;
      plugin: InstalledThirdPartyPlugin;
      /** Known capabilities declared by this plugin; falls back to consented capabilities when unavailable. */
      declaredCapabilities?: readonly PluginCapability[];
      submitting?: boolean;
      error?: string;
      onClose(): void;
      onApprove(consentedCapabilities: PluginCapabilityKind[]): void | Promise<void>;
    };

/** Modal dialog for reviewing a third-party plugin's identity, SHA-256, risks, and capability consent. */
export function PluginConsentDialog(props: PluginConsentDialogProps): React.JSX.Element | null {
  const { open, language = "zh-CN", submitting = false, error = "", onClose, onApprove } = props;
  const c = copy[language === "en" ? "en" : "zh-CN"];
  const titleId = useId();
  const [selected, setSelected] = useState<PluginCapabilityKind[]>([]);
  const [copiedHash, setCopiedHash] = useState(false);

  const reviewIdentityKey = props.mode === "install"
    ? `${props.review.pluginKey}:${props.review.sha256}`
    : `${props.plugin.pluginKey}:${props.plugin.sha256}:${props.plugin.consentedCapabilities.join(",")}`;

  useEffect(() => {
    if (!open) return;
    setCopiedHash(false);
    if (props.mode === "install") {
      // Fail-closed: start with zero capabilities approved until the user explicitly consents.
      setSelected([]);
    } else {
      setSelected([...props.plugin.consentedCapabilities]);
    }
  }, [open, props.mode, reviewIdentityKey]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.isComposing || submitting) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, submitting, onClose]);

  if (!open) return null;

  const isInstall = props.mode === "install";
  const identity = isInstall
    ? {
        name: props.review.name,
        version: props.review.version,
        publisher: props.review.publisher,
        pluginKey: props.review.pluginKey,
        description: props.review.description,
        sha256: props.review.sha256,
        source: props.source,
        alreadyInstalled: props.review.alreadyInstalled,
        riskSummary: props.review.riskSummary,
      }
    : {
        name: props.plugin.name,
        version: props.plugin.version,
        publisher: props.plugin.publisher,
        pluginKey: props.plugin.pluginKey,
        description: undefined,
        sha256: props.plugin.sha256,
        source: props.plugin.source,
        alreadyInstalled: false,
        riskSummary: [] as string[],
      };

  const capabilities: readonly PluginCapability[] = isInstall
    ? props.review.declaredCapabilities
    : props.declaredCapabilities && props.declaredCapabilities.length > 0
      ? props.declaredCapabilities
      : props.plugin.consentedCapabilities.length > 0
        ? props.plugin.consentedCapabilities.map((kind) =>
            kind === "remote:read" ? { kind: "remote:read", paths: [] } : { kind },
          )
        : PLUGIN_CAPABILITY_KINDS.map((kind) =>
            kind === "remote:read" ? { kind: "remote:read", paths: [] } : { kind },
          );

  const requiredKinds = [...new Set(capabilities.map((cap) => cap.kind))];
  const allRequiredConsented = requiredKinds.every((kind) => selected.includes(kind));
  const canSubmit = isInstall
    ? !submitting && !identity.alreadyInstalled && allRequiredConsented
    : !submitting;

  const toggleCapability = (kind: PluginCapabilityKind, checked: boolean): void => {
    setSelected((prev) => {
      if (checked) return prev.includes(kind) ? prev : [...prev, kind];
      return prev.filter((item) => item !== kind);
    });
  };

  const handleCopyHash = async (): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(identity.sha256);
      setCopiedHash(true);
    } catch {
      setCopiedHash(false);
    }
  };

  return (
    <div
      className="dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) onClose();
      }}
    >
      <div
        className="dialog-card plugin-consent-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <header className="plugin-consent-dialog__header">
          <div>
            <span className="plugin-consent-dialog__eyebrow">
              {isInstall ? c.installEyebrow : c.reviewEyebrow}
            </span>
            <h2 id={titleId}>{isInstall ? c.installTitle : c.reviewTitle}</h2>
          </div>
          <button
            type="button"
            className="plugin-consent-dialog__close"
            aria-label={c.closeAria}
            disabled={submitting}
            onClick={onClose}
          >
            ×
          </button>
        </header>

        <div className="plugin-consent-dialog__body">
          <section className="plugin-consent-dialog__identity">
            <div className="plugin-consent-dialog__title-row">
              <strong>{identity.name}</strong>
              <span className="plugin-consent-dialog__badge">v{identity.version}</span>
              <code className="plugin-consent-dialog__code">{identity.pluginKey}</code>
            </div>
            <div className="plugin-consent-dialog__meta-row">
              <span>{c.publisher}: <strong>{identity.publisher}</strong></span>
              <span className="plugin-consent-dialog__source" title={formatSourceSummary(identity.source)}>
                {c.source}: <code>{formatSourceSummary(identity.source)}</code>
              </span>
            </div>
            {identity.description ? (
              <p className="plugin-consent-dialog__desc">{identity.description}</p>
            ) : null}
            <div className="plugin-consent-dialog__hash-row">
              <span className="plugin-consent-dialog__hash-label">{c.sha256}</span>
              <code className="plugin-consent-dialog__hash-value" title={identity.sha256}>
                {truncateSha256(identity.sha256)}
              </code>
              <button
                type="button"
                className="settings-button settings-button--small"
                onClick={() => void handleCopyHash()}
              >
                {copiedHash ? c.copiedHash : c.copyHash}
              </button>
            </div>
          </section>

          {identity.alreadyInstalled ? (
            <p className="plugin-consent-dialog__alert" role="alert">{c.alreadyInstalled}</p>
          ) : null}

          {error ? (
            <p className="plugin-consent-dialog__alert" role="alert">{error}</p>
          ) : null}

          {identity.riskSummary.length > 0 ? (
            <section className="plugin-consent-dialog__risks" aria-label={c.riskSummaryTitle}>
              <h3>{c.riskSummaryTitle}</h3>
              <ul>
                {identity.riskSummary.map((risk, index) => (
                  <li key={`${index}-${risk}`}>{risk}</li>
                ))}
              </ul>
            </section>
          ) : null}

          <section className="plugin-consent-dialog__capabilities" aria-label={c.capabilitiesTitle}>
            <div className="plugin-consent-dialog__cap-header">
              <h3>{c.capabilitiesTitle}</h3>
              {capabilities.length > 1 ? (
                <button
                  type="button"
                  className="settings-button settings-button--small"
                  disabled={submitting || allRequiredConsented}
                  onClick={() => setSelected([...requiredKinds])}
                >
                  {c.selectAll}
                </button>
              ) : null}
            </div>
            {capabilities.length === 0 ? (
              <p className="plugin-consent-dialog__hint">{c.noCapabilities}</p>
            ) : (
              <>
                <p className="plugin-consent-dialog__hint">
                  {isInstall ? c.installRequiredHint : c.reviewHint}
                </p>
                <ul className="plugin-consent-dialog__cap-list">
                  {capabilities.map((capability) => {
                    const checked = selected.includes(capability.kind);
                    const category = capabilityCategories[capability.kind];
                    const paths = capability.kind === "remote:read" ? capability.paths : [];
                    return (
                      <li key={capability.kind} className="plugin-consent-dialog__cap-item">
                        <label className="plugin-consent-dialog__cap-row">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={submitting}
                            onChange={(event) => toggleCapability(capability.kind, event.currentTarget.checked)}
                          />
                          <span className="plugin-consent-dialog__cap-text">
                            <span className="plugin-consent-dialog__cap-top">
                              <strong>{capabilityDisplayLabel(capability.kind, language)}</strong>
                              <span className="plugin-consent-dialog__cap-tag">{category.tag}</span>
                              <code className="plugin-consent-dialog__code">{capability.kind}</code>
                            </span>
                            {paths.length > 0 ? (
                              <small className="plugin-consent-dialog__cap-paths">
                                {c.pathsLabel} <code>{paths.join(", ")}</code>
                              </small>
                            ) : null}
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
                {isInstall && !allRequiredConsented ? (
                  <p className="plugin-consent-dialog__warning" role="status">
                    {c.missingConsentHint}
                  </p>
                ) : null}
              </>
            )}
          </section>
        </div>

        <footer className="plugin-consent-dialog__footer">
          <button
            type="button"
            className="settings-button"
            disabled={submitting}
            onClick={onClose}
          >
            {c.cancel}
          </button>
          <button
            type="button"
            className="settings-button settings-button--primary"
            disabled={!canSubmit}
            onClick={() => void onApprove(selected)}
          >
            {submitting
              ? (isInstall ? c.installing : c.saving)
              : (isInstall ? c.approveAndInstall : c.savePermissions)}
          </button>
        </footer>
      </div>
    </div>
  );
}
