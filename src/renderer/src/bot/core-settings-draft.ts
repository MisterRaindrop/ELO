import type { Language } from "../../../shared/contracts";
import type { CoreSettings } from "../../../shared/execution-contracts";
import {
  normalizeProxyBypassRules,
  normalizeProxyUrl,
  PROXY_URL_FAILURE_COPY,
  PROXY_URL_FAILURE_COPY_ZH,
  type ProxyUrlFailureCode,
} from "../../../shared/network/network-proxy";
import { activeLanguage } from "../locale";
import { pluginModelOf } from "./plugin-model-draft";

/** The form as typed: numbers stay text until they are valid, so a half-typed value is not saved. */
export type Draft = Omit<CoreSettings, "maxDurationHours" | "maxRounds" | "groupMaxConcurrent" | "groupMaxRounds" | "groupMaxDurationHours"> & {
  maxDurationHours: string; maxRounds: string; groupMaxConcurrent: string; groupMaxRounds: string; groupMaxDurationHours: string;
};

function formatBypassForDisplay(rules: string | undefined): string {
  return rules
    ? rules.split(";").map((entry) => entry.trim()).filter(Boolean).join(", ")
    : "";
}

export function draftOf(settings: CoreSettings): Draft {
  return {
    ...settings,
    proxyBypassRules: formatBypassForDisplay(settings.proxyBypassRules),
    aiProxyBypassRules: formatBypassForDisplay(settings.aiProxyBypassRules),
    maxDurationHours: String(settings.maxDurationHours), maxRounds: String(settings.maxRounds),
    groupMaxConcurrent: String(settings.groupMaxConcurrent), groupMaxRounds: String(settings.groupMaxRounds),
    groupMaxDurationHours: String(settings.groupMaxDurationHours),
  };
}

/** The settings to save, or what is wrong with the draft. */
export function settingsOf(
  draft: Draft,
  language?: Language,
): { settings: CoreSettings } | { error: string; proxyErrorCode?: ProxyUrlFailureCode; aiProxyErrorCode?: ProxyUrlFailureCode } {
  const en = activeLanguage(language) === "en";
  const number = (text: string, min: number, max: number, integer: boolean): number | undefined => {
    const value = Number(text);
    return text.trim() && Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value)) ? value : undefined;
  };
  const maxDurationHours = number(draft.maxDurationHours, 1 / 60, 72, false);
  const maxRounds = number(draft.maxRounds, 1, 500, true);
  const groupMaxConcurrent = number(draft.groupMaxConcurrent, 1, 20, true);
  const groupMaxRounds = number(draft.groupMaxRounds, 1, 2_000, true);
  const groupMaxDurationHours = number(draft.groupMaxDurationHours, 0.25, 168, false);
  if (maxDurationHours === undefined) return { error: en ? "Max duration must be between 1 minute and 72 hours" : "最长时间要在 1 分钟至 72 小时之间" };
  if (maxRounds === undefined) return { error: en ? "Max rounds must be an integer between 1 and 500" : "最多轮数要是 1–500 的整数" };
  if (groupMaxConcurrent === undefined) return { error: en ? "Group concurrency must be an integer between 1 and 20" : "群聊同时推进要是 1–20 的整数" };
  if (groupMaxRounds === undefined) return { error: en ? "Group total rounds must be an integer between 1 and 2000" : "群聊总轮数要是 1–2000 的整数" };
  if (groupMaxDurationHours === undefined) return { error: en ? "Group total duration must be between 0.25 and 168 hours" : "群聊总时长要在 0.25–168 小时之间" };
  const proxyResult = normalizeProxyUrl(draft.proxy);
  const aiProxyResult = normalizeProxyUrl(draft.aiProxy);
  if (!proxyResult.ok || !aiProxyResult.ok) {
    const proxyErrorCode = !proxyResult.ok ? proxyResult.code : undefined;
    const aiProxyErrorCode = !aiProxyResult.ok ? aiProxyResult.code : undefined;
    const code = (proxyErrorCode ?? aiProxyErrorCode)!;
    return {
      error: en ? PROXY_URL_FAILURE_COPY[code] : PROXY_URL_FAILURE_COPY_ZH[code],
      ...(proxyErrorCode ? { proxyErrorCode } : {}),
      ...(aiProxyErrorCode ? { aiProxyErrorCode } : {}),
    };
  }
  const proxyBypassRules = normalizeProxyBypassRules(draft.proxyBypassRules);
  const aiProxyBypassRules = normalizeProxyBypassRules(draft.aiProxyBypassRules);
  if (draft.reviewSpec.length > 20_000) return { error: en ? "Cross-review spec is too long (max 20,000 characters)" : "交叉审核规范太长（最多 20000 字）" };
  if (draft.dispatchRules.trim().length > 6_000) return { error: en ? "Dispatch rules are too long (max 6,000 characters)" : "派活规则太长（最多 6000 字）" };
  const modelResult = pluginModelOf(draft.pluginModel);
  if ("error" in modelResult) return modelResult;
  const { pluginModel } = modelResult;
  return {
    settings: {
      ...draft,
      maxDurationHours,
      maxRounds,
      groupMaxConcurrent,
      groupMaxRounds,
      groupMaxDurationHours,
      proxy: proxyResult.value,
      proxyBypassRules,
      aiProxy: aiProxyResult.value,
      aiProxyBypassRules,
      proxyLocalTerminals: Boolean(draft.proxyLocalTerminals),
      pluginModel,
    },
  };
}
