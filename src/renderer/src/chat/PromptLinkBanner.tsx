import { useCallback, useEffect, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import {
  buildPromptLink,
  parsePromptLink,
  type PromptLinkDraft,
} from "../../../shared/prompt-links";

const copy = {
  "zh-CN": {
    region: "提示词链接草稿",
    title: "收到提示词链接草稿",
    subtitle: "仅预填草稿，不会自动发送。",
    repoLabel: "仓库",
    prLabel: "PR",
    providerLabel: "提供商",
    modelLabel: "模型",
    threadLabel: "会话",
    warningTitle: "安全提示",
    strippedChars: (count: number) => `已移除 ${count} 个不可见 Unicode 字符`,
    useDraft: "使用草稿",
    dismiss: "忽略",
    copyLink: "复制提示词链接",
    copied: "已复制",
    copyLinkTitle: "复制可分享的 elo:// 提示词链接",
  },
  en: {
    region: "Prompt link draft",
    title: "Incoming Prompt Link Draft",
    subtitle: "Prefills the composer only — never auto-sends.",
    repoLabel: "Repo",
    prLabel: "PR",
    providerLabel: "Provider",
    modelLabel: "Model",
    threadLabel: "Thread",
    warningTitle: "Security Warning",
    strippedChars: (count: number) =>
      `Stripped ${count} invisible Unicode ${count === 1 ? "character" : "characters"}`,
    useDraft: "Use Draft",
    dismiss: "Dismiss",
    copyLink: "Copy Prompt Link",
    copied: "Copied",
    copyLinkTitle: "Copy a shareable elo:// prompt link",
  },
} as const;

export function parseIncomingPromptLinkValue(raw: string | null | undefined): PromptLinkDraft | null {
  if (!raw || !raw.trim()) return null;
  const parsed = parsePromptLink(raw);
  return parsed.ok ? parsed.draft : null;
}

export function extractIncomingPromptLinkFromLocation(search: string, hash: string): PromptLinkDraft | null {
  const candidates: string[] = [];
  if (search) {
    const params = new URLSearchParams(search);
    for (const key of ["promptLink", "prompt_link", "elo"]) {
      const val = params.get(key);
      if (val) candidates.push(val);
    }
  }
  if (hash) {
    const trimmed = hash.replace(/^#/u, "");
    if (/^elo:\/\//iu.test(trimmed)) {
      candidates.push(trimmed);
    } else {
      const hashParams = new URLSearchParams(trimmed);
      for (const key of ["promptLink", "prompt_link", "elo"]) {
        const val = hashParams.get(key);
        if (val) candidates.push(val);
      }
    }
  }
  for (const candidate of candidates) {
    const draft = parseIncomingPromptLinkValue(candidate);
    if (draft) return draft;
  }
  return null;
}

export interface PromptLinkBannerProps {
  draft: PromptLinkDraft | null;
  language: Language;
  onUseDraft(draft: PromptLinkDraft): void;
  onDismiss(): void;
}

export function PromptLinkBanner({
  draft,
  language,
  onUseDraft,
  onDismiss,
}: PromptLinkBannerProps): React.JSX.Element | null {
  const t = copy[language] ?? copy.en;

  if (!draft) return null;

  const hasWarning = draft.hadInvisibleChars || draft.warnings.length > 0;

  return (
    <section
      className={`prompt-link-banner${hasWarning ? " prompt-link-banner--warning" : ""}`}
      aria-label={t.region}
      data-testid="prompt-link-banner"
    >
      <div className="prompt-link-banner__head">
        <div className="prompt-link-banner__title-group">
          <strong className="prompt-link-banner__title">{t.title}</strong>
          <span className="prompt-link-banner__subtitle">{t.subtitle}</span>
        </div>
        <div className="prompt-link-banner__actions">
          <button
            type="button"
            className="prompt-link-banner__btn prompt-link-banner__btn--primary"
            onClick={() => onUseDraft(draft)}
          >
            {t.useDraft}
          </button>
          <button
            type="button"
            className="prompt-link-banner__btn"
            onClick={onDismiss}
          >
            {t.dismiss}
          </button>
        </div>
      </div>

      {(draft.repo || draft.pr || draft.provider || draft.model || draft.threadId) ? (
        <div className="prompt-link-banner__badges" data-testid="prompt-link-badges">
          {draft.repo ? (
            <span className="prompt-link-banner__badge" data-testid="prompt-link-badge-repo">
              {t.repoLabel}: {draft.repo}
            </span>
          ) : null}
          {draft.pr ? (
            <span className="prompt-link-banner__badge" data-testid="prompt-link-badge-pr">
              {t.prLabel}: {draft.pr}
            </span>
          ) : null}
          {draft.provider ? (
            <span className="prompt-link-banner__badge" data-testid="prompt-link-badge-provider">
              {t.providerLabel}: {draft.provider}
            </span>
          ) : null}
          {draft.model ? (
            <span className="prompt-link-banner__badge" data-testid="prompt-link-badge-model">
              {t.modelLabel}: {draft.model}
            </span>
          ) : null}
          {draft.kind === "thread" && draft.threadId ? (
            <span className="prompt-link-banner__badge" data-testid="prompt-link-badge-thread">
              {t.threadLabel}: {draft.threadId}
            </span>
          ) : null}
        </div>
      ) : null}

      {hasWarning ? (
        <div
          className="prompt-link-banner__warning"
          role="alert"
          data-testid="prompt-link-warning"
        >
          <div className="prompt-link-banner__warning-head">
            <strong>{t.warningTitle}</strong>
            {draft.hadInvisibleChars && draft.strippedCharCount > 0 ? (
              <span
                className="prompt-link-banner__stripped-badge"
                data-testid="prompt-link-stripped-count"
              >
                {t.strippedChars(draft.strippedCharCount)}
              </span>
            ) : null}
          </div>
          {draft.warnings.length > 0 ? (
            <ul className="prompt-link-banner__warning-list">
              {draft.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {draft.prompt ? (
        <p className="prompt-link-banner__preview" data-testid="prompt-link-preview">
          {draft.prompt}
        </p>
      ) : null}
    </section>
  );
}

export interface CopyPromptLinkButtonProps {
  language: Language;
  prompt?: string;
  repo?: string;
  pr?: string;
  provider?: string;
  model?: string;
  environmentId?: string;
  threadId?: string;
  kind?: "new" | "thread";
  baseUrl?: string;
  className?: string;
  onCopied?(url: string): void;
  onError?(message: string): void;
}

export function CopyPromptLinkButton({
  language,
  prompt,
  repo,
  pr,
  provider,
  model,
  environmentId,
  threadId,
  kind,
  baseUrl,
  className = "chat-view__header-btn",
  onCopied,
  onError,
}: CopyPromptLinkButtonProps): React.JSX.Element {
  const t = copy[language] ?? copy.en;
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => {
    if (timerRef.current !== undefined) clearTimeout(timerRef.current);
  }, []);

  const handleCopy = useCallback(async (): Promise<void> => {
    try {
      const resolvedKind: "new" | "thread" =
        kind ?? (environmentId && threadId ? "thread" : "new");
      const url = buildPromptLink({
        kind: resolvedKind,
        ...(resolvedKind === "thread" ? { environmentId, threadId } : {}),
        ...(prompt?.trim() ? { prompt: prompt.trim() } : {}),
        ...(repo?.trim() ? { repo: repo.trim() } : {}),
        ...(pr?.trim() ? { pr: pr.trim() } : {}),
        ...(provider?.trim() ? { provider: provider.trim() } : {}),
        ...(model?.trim() ? { model: model.trim() } : {}),
        ...(baseUrl ? { baseUrl } : {}),
      });
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard API unavailable");
      }
      await navigator.clipboard.writeText(url);
      setCopied(true);
      onCopied?.(url);
      if (timerRef.current !== undefined) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch (reason) {
      onError?.(reason instanceof Error ? reason.message : String(reason));
    }
  }, [baseUrl, environmentId, kind, model, onCopied, onError, pr, prompt, provider, repo, threadId]);

  return (
    <button
      type="button"
      className={className}
      title={t.copyLinkTitle}
      aria-label={copied ? t.copied : t.copyLink}
      data-testid="copy-prompt-link-btn"
      onClick={() => void handleCopy()}
    >
      {copied ? t.copied : t.copyLink}
    </button>
  );
}
