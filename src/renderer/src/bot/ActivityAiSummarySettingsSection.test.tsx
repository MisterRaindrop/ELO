// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  activityChannels,
  type ActivityAiSummarySettings,
  type ActivityAiSummarySettingsSnapshot,
} from "../../../shared/activity";
import { defaultPluginModelSettings } from "../../../shared/plugins/plugin-model-settings";
import { pluginModelChannels } from "../../../shared/settings/plugin-model-channels";
import { ACTIVITY_AI_SUMMARY_CHANGED_EVENT, ActivityAiSummarySettingsSection } from "./ActivityAiSummarySettingsSection";
import type { BotClient } from "./bot-client";

afterEach(() => {
  cleanup();
});

function makeSnapshot(overrides: Partial<ActivityAiSummarySettings> = {}, ready = true): ActivityAiSummarySettingsSnapshot {
  const settings: ActivityAiSummarySettings = {
    enabled: false,
    provider: "follow-default",
    models: { deepseek: "", openai: "", custom: "" },
    ...overrides,
  };
  const provider = settings.provider === "follow-default" ? "deepseek" : settings.provider;
  return {
    settings,
    resolved: {
      ready,
      provider,
      providerLabel: provider === "openai" ? "OpenAI" : provider === "custom" ? "OpenAI 兼容接口" : "DeepSeek",
      model: settings.models[provider] || (provider === "deepseek" ? "deepseek-v4-pro" : "gpt-4o-mini"),
      ...(ready ? {} : { reason: "尚未配置 API 密钥" }),
    },
    availableProviders: { deepseek: true, openai: true, custom: false },
  };
}

describe("ActivityAiSummarySettingsSection", () => {
  it("loads readiness, toggles enabled state, switches provider/model, and notifies open inbox", async () => {
    let current = makeSnapshot();
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === activityChannels.aiSummarySettingsGet) return current;
      if (channel === activityChannels.aiSummarySettingsSave) {
        current = makeSnapshot(payload as ActivityAiSummarySettings);
        return current;
      }
      if (channel === pluginModelChannels.catalog) {
        return {
          status: "fetched",
          fetchedAt: "2026-12-11T08:00:00.000Z",
          models: [
            { id: "deepseek-chat", label: "DeepSeek Chat" },
            { id: "gpt-4o-mini", label: "GPT-4o mini" },
          ],
        };
      }
      return undefined;
    });
    const client = { invoke } as unknown as BotClient;
    const onChanged = vi.fn();
    window.addEventListener(ACTIVITY_AI_SUMMARY_CHANGED_EVENT, onChanged);

    render(
      <ActivityAiSummarySettingsSection
        client={client}
        pluginModel={defaultPluginModelSettings}
        agentSecrets={{ deepseek: true, openai: true, "openai-compatible": false }}
        language="zh-CN"
      />,
    );

    const toggle = await screen.findByRole("switch", { name: "启用收件箱智能摘要" });
    await waitFor(() => expect(screen.getByText(/已就绪 · DeepSeek · deepseek-v4-pro/u)).toBeInTheDocument());
    expect(toggle).toHaveAttribute("aria-checked", "false");

    fireEvent.click(toggle);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(activityChannels.aiSummarySettingsSave, expect.objectContaining({ enabled: true })));
    expect(onChanged).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByRole("combobox", { name: "摘要模型来源" }), { target: { value: "openai" } });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(activityChannels.aiSummarySettingsSave, expect.objectContaining({ provider: "openai" })));

    const picker = await screen.findByRole("combobox", { name: "模型" });
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole("option", { name: /GPT-4o mini/u }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(
      activityChannels.aiSummarySettingsSave,
      expect.objectContaining({ provider: "openai", models: expect.objectContaining({ openai: "gpt-4o-mini" }) }),
    ));

    window.removeEventListener(ACTIVITY_AI_SUMMARY_CHANGED_EVENT, onChanged);
  });

  it("disables controls until saved snapshot arrives, keeps invalid custom draft separate from switch toggle, and refreshes on savedRevision", async () => {
    let resolveLoad!: (value: ActivityAiSummarySettingsSnapshot) => void;
    let current = makeSnapshot({ enabled: true, provider: "openai", models: { deepseek: "", openai: "gpt-4o-mini", custom: "" } });
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === activityChannels.aiSummarySettingsGet) {
        if (invoke.mock.calls.filter(([c]) => c === activityChannels.aiSummarySettingsGet).length === 1) {
          return new Promise<ActivityAiSummarySettingsSnapshot>((resolve) => { resolveLoad = resolve; });
        }
        return current;
      }
      if (channel === activityChannels.aiSummarySettingsSave) {
        const next = payload as ActivityAiSummarySettings;
        if (next.models.openai.includes(" ")) throw new Error("模型名里不能有空格或换行");
        current = makeSnapshot(next);
        return current;
      }
      if (channel === pluginModelChannels.catalog) {
        return { status: "fetched", fetchedAt: null, models: [{ id: "gpt-4o-mini", label: "GPT-4o mini" }] };
      }
      return undefined;
    });
    const client = { invoke } as unknown as BotClient;

    const { rerender } = render(
      <ActivityAiSummarySettingsSection
        client={client}
        pluginModel={defaultPluginModelSettings}
        agentSecrets={{ deepseek: true, openai: true, "openai-compatible": false }}
        savedRevision={0}
        language="zh-CN"
      />,
    );

    // Controls stay disabled while initial snapshot is pending so clicks cannot overwrite saved overrides.
    const toggle = screen.getByRole("switch", { name: "启用收件箱智能摘要" });
    expect(toggle).toBeDisabled();
    resolveLoad(current);
    await waitFor(() => expect(toggle).not.toBeDisabled());
    expect(toggle).toHaveAttribute("aria-checked", "true");

    // Open custom input, type an invalid model draft, then disable the switch without blur-saving the invalid draft.
    fireEvent.click(await screen.findByRole("combobox", { name: "模型" }));
    fireEvent.click(await screen.findByRole("option", { name: "自定义…" }));
    const customInput = screen.getByRole("textbox", { name: "指定模型（可选）" });
    fireEvent.change(customInput, { target: { value: "invalid model" } });
    fireEvent.click(toggle);

    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
    expect(invoke).toHaveBeenCalledWith(
      activityChannels.aiSummarySettingsSave,
      expect.objectContaining({ enabled: false, provider: "openai", models: expect.objectContaining({ openai: "gpt-4o-mini" }) }),
    );

    // Confirming a parent save increments savedRevision and triggers a fresh readiness read.
    const readsBefore = invoke.mock.calls.filter(([c]) => c === activityChannels.aiSummarySettingsGet).length;
    rerender(
      <ActivityAiSummarySettingsSection
        client={client}
        pluginModel={defaultPluginModelSettings}
        agentSecrets={{ deepseek: true, openai: true, "openai-compatible": false }}
        savedRevision={1}
        language="zh-CN"
      />,
    );
    await waitFor(() => expect(invoke.mock.calls.filter(([c]) => c === activityChannels.aiSummarySettingsGet).length).toBeGreaterThan(readsBefore));
  });
});
