import type React from "react";
import { useEffect, useState } from "react";
import { ipcChannels, type Language } from "../../../../shared/contracts";
import {
  formatRecalledLessonsPrompt,
  KNOWLEDGE_FLYWHEEL_IPC_CHANNELS,
  resolveKnowledgeInvoke,
  type KnowledgeFlywheelInvoke,
  type LessonCategory,
  type LessonSeverity,
  type RecalledLesson,
  type RecallQuery,
} from "./knowledge-flywheel-types";
import "./knowledge-flywheel.css";

export interface KnowledgeRecallBannerProps {
  /** Preloaded recalled lessons; when omitted, `query` + `onRecall`/`invoke` can load lessons automatically. */
  lessons?: readonly RecalledLesson[];
  query?: RecallQuery;
  language?: Language;
  defaultExpanded?: boolean;
  onRecall?: (query: RecallQuery) => Promise<RecalledLesson[]>;
  invoke?: KnowledgeFlywheelInvoke;
  /** Called when the user clicks "Copy / Inject Context". Falls back to clipboard write. */
  onInjectContext?: (promptMarkdown: string) => void | Promise<void>;
}

const copy = {
  "zh-CN": {
    heading: "自动召回仓库知识",
    loading: "正在召回相关历史经验…",
    copyAll: "复制 / 注入上下文",
    copied: "已复制 / 注入",
    showRule: "展开规则",
    hideRule: "收起规则",
    copySingle: "注入此条",
    categories: {
      "bug-pattern": "缺陷模式",
      "ci-fix": "CI 修复",
      architecture: "架构约束",
      security: "安全规则",
      "review-rule": "评审规范",
    } satisfies Record<LessonCategory, string>,
    severities: {
      high: "高",
      medium: "中",
      low: "低",
    } satisfies Record<LessonSeverity, string>,
  },
  en: {
    heading: "Recalled Repository Knowledge",
    loading: "Recalling relevant lessons…",
    copyAll: "Copy / Inject Context",
    copied: "Copied / Injected",
    showRule: "Show Rule",
    hideRule: "Hide Rule",
    copySingle: "Inject Lesson",
    categories: {
      "bug-pattern": "bug-pattern",
      "ci-fix": "ci-fix",
      architecture: "architecture",
      security: "security",
      "review-rule": "review-rule",
    } satisfies Record<LessonCategory, string>,
    severities: {
      high: "HIGH",
      medium: "MED",
      low: "LOW",
    } satisfies Record<LessonSeverity, string>,
  },
} as const;

export function KnowledgeRecallBanner({
  lessons: lessonsProp,
  query,
  language = "zh-CN",
  defaultExpanded = true,
  onRecall,
  invoke,
  onInjectContext,
}: KnowledgeRecallBannerProps): React.JSX.Element | null {
  const t = copy[language === "en" ? "en" : "zh-CN"];
  const caller = resolveKnowledgeInvoke(invoke);
  const [fetchedLessons, setFetchedLessons] = useState<RecalledLesson[]>([]);
  const [loading, setLoading] = useState(false);
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [openRules, setOpenRules] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const queryKey = query
    ? JSON.stringify([query.repoPath, query.changedFiles ?? [], query.queryText ?? "", query.maxResults ?? 5])
    : "";

  useEffect(() => {
    if (lessonsProp !== undefined || !query) return;
    if (!onRecall && !caller) return;
    let active = true;
    setLoading(true);

    const request = onRecall
      ? onRecall(query)
      : caller!<RecalledLesson[]>(KNOWLEDGE_FLYWHEEL_IPC_CHANNELS.recall, query);

    void request
      .then((result) => {
        if (active && Array.isArray(result)) setFetchedLessons(result);
      })
      .catch(() => {
        if (active) setFetchedLessons([]);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [caller, lessonsProp, onRecall, query, queryKey]);

  const lessons = lessonsProp ?? fetchedLessons;

  if (!loading && lessons.length === 0) {
    return null;
  }

  const deliverContext = async (targetLessons: readonly RecalledLesson[], key: string): Promise<void> => {
    const prompt = formatRecalledLessonsPrompt(targetLessons);
    if (!prompt) return;
    try {
      if (onInjectContext) {
        await onInjectContext(prompt);
      } else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(prompt);
      } else if (typeof window !== "undefined" && window.moshi?.invoke) {
        await window.moshi.invoke(ipcChannels.clipboardWriteText, { text: prompt });
      }
      setCopiedId(key);
      setTimeout(() => setCopiedId((current) => (current === key ? null : current)), 1500);
    } catch {
      // Best-effort copy/inject.
    }
  };

  const toggleRule = (id: string): void => {
    setOpenRules((current) => ({ ...current, [id]: !current[id] }));
  };

  return (
    <section
      className="kb-recall-banner"
      aria-label={t.heading}
      data-testid="knowledge-recall-banner"
    >
      <div className="kb-recall-banner__head">
        <button
          type="button"
          className="kb-recall-banner__toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
          <span>{t.heading}</span>
          <span className="kb-recall-banner__count">{lessons.length}</span>
        </button>

        {lessons.length > 0 ? (
          <div className="kb-recall-banner__actions">
            <button
              type="button"
              className="monaco-code__btn"
              onClick={() => void deliverContext(lessons, "all")}
            >
              {copiedId === "all" ? t.copied : t.copyAll}
            </button>
          </div>
        ) : null}
      </div>

      {loading && lessons.length === 0 ? (
        <p className="kb-recall-banner__summary">{t.loading}</p>
      ) : null}

      {expanded && lessons.length > 0 ? (
        <ul className="kb-recall-banner__list">
          {lessons.map((lesson) => {
            const ruleOpen = Boolean(openRules[lesson.id]);
            return (
              <li
                key={lesson.id}
                className="kb-recall-banner__item"
                data-testid={`recalled-lesson-${lesson.id}`}
              >
                <div className="kb-recall-banner__item-head">
                  <div className="kb-recall-banner__item-title">
                    <span className="kb-badge kb-badge--category">
                      {t.categories[lesson.category]}
                    </span>
                    <span className={`kb-badge kb-badge--sev-${lesson.severity}`}>
                      {t.severities[lesson.severity]}
                    </span>
                    <span>{lesson.title}</span>
                  </div>
                  <div className="kb-recall-banner__actions">
                    <button
                      type="button"
                      className="monaco-code__btn"
                      aria-expanded={ruleOpen}
                      onClick={() => toggleRule(lesson.id)}
                    >
                      {ruleOpen ? t.hideRule : t.showRule}
                    </button>
                    <button
                      type="button"
                      className="monaco-code__btn"
                      onClick={() => void deliverContext([lesson], lesson.id)}
                    >
                      {copiedId === lesson.id ? t.copied : t.copySingle}
                    </button>
                  </div>
                </div>

                <p className="kb-recall-banner__summary">{lesson.summary}</p>

                {lesson.matchedFiles.length > 0 ? (
                  <div className="kb-recall-banner__files">
                    {lesson.matchedFiles.map((file) => (
                      <span key={file} className="kb-recall-banner__file-chip">
                        {file}
                      </span>
                    ))}
                  </div>
                ) : null}

                {ruleOpen ? (
                  <pre className="kb-recall-banner__rule" data-testid={`recalled-rule-${lesson.id}`}>
                    {lesson.ruleMarkdown}
                  </pre>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
