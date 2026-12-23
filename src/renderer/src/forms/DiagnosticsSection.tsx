import { useEffect, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { t } from "../../../shared/i18n";
import {
  SettingsGroupCard,
  SettingsRowControl,
  SettingsSegmented,
} from "./orca-settings-controls";

export type DiagnosticsFormat = "json" | "markdown";

export interface DiagnosticsExportResult {
  canceled?: boolean;
  filePath?: string;
  format: DiagnosticsFormat;
  summary: string;
}

export type DiagnosticsInvoke = <T>(channel: string, payload?: unknown) => Promise<T>;

export interface DiagnosticsSectionProps {
  language: Language;
  invoke?: DiagnosticsInvoke;
}

const DIAGNOSTICS_EXPORT_CHANNEL = "diagnostics:export";

const bridgeInvoke: DiagnosticsInvoke = async (channel, payload) => window.moshi.invoke(channel, payload);

function resolveInvoke(invoke?: DiagnosticsInvoke): DiagnosticsInvoke | undefined {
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

function isDiagnosticsExportResult(value: unknown): value is DiagnosticsExportResult {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.format === "json" || candidate.format === "markdown") &&
    typeof candidate.summary === "string"
  );
}

const copy = {
  "zh-CN": {
    formatLabel: "导出格式",
    formatDesc: "Markdown 适合直接附在 Issue 或工单中；JSON 适合程序化分析。",
    markdownLabel: "Markdown (.md)",
    jsonLabel: "JSON (.json)",
    actionLabel: "一键导出脱敏诊断包",
    actionDesc: "自动收集应用版本、运行时环境、沙箱能力与最近日志摘要，并自动脱敏所有 Token、密钥与私钥。",
    redactionBadge: "自动脱敏",
    canceled: "已取消导出诊断包。",
    summaryHeading: "导出摘要",
    copyPath: "复制路径",
    unavailable: "当前环境暂不支持诊断包导出。",
  },
  en: {
    formatLabel: "Export format",
    formatDesc: "Markdown is easy to paste into bug reports; JSON is ideal for automated tooling.",
    markdownLabel: "Markdown (.md)",
    jsonLabel: "JSON (.json)",
    actionLabel: "One-click redacted bundle",
    actionDesc: "Collects app version, runtime profile, sandbox capabilities, and recent log summaries while automatically redacting tokens, API keys, and private keys.",
    redactionBadge: "Auto-redacted",
    canceled: "Diagnostic export was canceled.",
    summaryHeading: "Export summary",
    copyPath: "Copy path",
    unavailable: "Diagnostic bundle export is unavailable in this environment.",
  },
} as const;

/** One-click redacted diagnostics export section. */
export function DiagnosticsSection({
  language,
  invoke,
}: DiagnosticsSectionProps): React.JSX.Element {
  const c = copy[language];
  const caller = resolveInvoke(invoke);
  const [format, setFormat] = useState<DiagnosticsFormat>("markdown");
  const [exporting, setExporting] = useState(false);
  const [result, setResult] = useState<DiagnosticsExportResult | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  const [copiedPath, setCopiedPath] = useState(false);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const handleExport = async (): Promise<void> => {
    if (!caller) {
      setErrorMessage(c.unavailable);
      return;
    }
    setExporting(true);
    setErrorMessage("");
    setResult(null);
    setCopiedPath(false);
    try {
      const response = await caller<unknown>(DIAGNOSTICS_EXPORT_CHANNEL, { format });
      if (!aliveRef.current) return;
      if (isDiagnosticsExportResult(response)) {
        setResult(response);
      } else {
        setErrorMessage(t(language, "diagnostics.exportFailed", { reason: c.unavailable }));
      }
    } catch (reason) {
      if (!aliveRef.current) return;
      setErrorMessage(t(language, "diagnostics.exportFailed", { reason: errorText(reason) }));
    } finally {
      if (aliveRef.current) setExporting(false);
    }
  };

  const handleCopyPath = async (filePath: string): Promise<void> => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(filePath);
        setCopiedPath(true);
      }
    } catch {
      // Clipboard may be unavailable in restricted contexts; ignore silently.
    }
  };

  return (
    <div className="phase2-section" role="region" aria-label={t(language, "diagnostics.title")}>
      <SettingsGroupCard
        title={t(language, "diagnostics.title")}
        description={t(language, "diagnostics.redactionNotice")}
        action={<span className="settings-chip settings-chip--ok">{c.redactionBadge}</span>}
      >
        <SettingsRowControl
          label={c.formatLabel}
          description={c.formatDesc}
          control={
            <SettingsSegmented<DiagnosticsFormat>
              ariaLabel={c.formatLabel}
              value={format}
              disabled={exporting}
              onChange={setFormat}
              options={[
                { value: "markdown", label: c.markdownLabel },
                { value: "json", label: c.jsonLabel },
              ]}
            />
          }
        />

        <SettingsRowControl
          label={c.actionLabel}
          description={c.actionDesc}
          control={
            <button
              type="button"
              className="settings-button settings-button--primary"
              disabled={exporting || !caller}
              onClick={() => void handleExport()}
            >
              {exporting ? t(language, "diagnostics.exporting") : t(language, "diagnostics.exportBundle")}
            </button>
          }
        />

        {!caller ? (
          <div className="orca-settings-block">
            <p className="settings-hint" role="status">{c.unavailable}</p>
          </div>
        ) : null}

        {errorMessage ? (
          <div className="orca-settings-block">
            <p className="orca-settings-error" role="alert">{errorMessage}</p>
          </div>
        ) : null}

        {result ? (
          <div className="orca-settings-block" role="status" aria-live="polite">
            {result.canceled ? (
              <p className="settings-hint">{c.canceled}</p>
            ) : (
              <div className="phase2-diagnostics-result">
                <div className="phase2-diagnostics-result__head">
                  <span className="settings-list__note--ok">
                    {t(language, "diagnostics.exported", { path: result.filePath ?? "" })}
                  </span>
                  {result.filePath ? (
                    <button
                      type="button"
                      className="settings-button settings-button--small"
                      aria-label={c.copyPath}
                      onClick={() => void handleCopyPath(result.filePath!)}
                    >
                      {copiedPath ? t(language, "app.copied") : t(language, "app.copy")}
                    </button>
                  ) : null}
                </div>
                {result.summary ? (
                  <div className="phase2-diagnostics-summary">
                    <strong className="phase2-diagnostics-summary__label">{c.summaryHeading}</strong>
                    <pre className="phase2-diagnostics-summary__pre mono">{result.summary}</pre>
                  </div>
                ) : null}
              </div>
            )}
          </div>
        ) : null}
      </SettingsGroupCard>
    </div>
  );
}
