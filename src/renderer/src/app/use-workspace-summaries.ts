import { useEffect, useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { AutopilotClient } from "../autopilot/autopilot-client";
import { summarizeRuns } from "../autopilot/summary";
import { ipcBotClient } from "../bot/bot-client";
import type { BotSidebarSummary } from "../bot/BotWorkspace";

export function useActivated(active: boolean): boolean {
  const [visited, setVisited] = useState(active);
  useEffect(() => { if (active) setVisited(true); }, [active]);
  return active || visited;
}

// Single-flight reads. Bursts of notifications during a read require at most one trailing refresh.
function subscribeSummary<T>(
  subscribe: (invalidate: () => void) => () => void,
  read: () => Promise<T>,
  publish: (value: T) => void,
  failed?: (error: unknown) => void,
): () => void {
  let stopped = false, reading = false, dirty = false;
  let timer: number | undefined;
  const invalidate = () => {
    dirty = true;
    if (!reading && timer === undefined && !stopped) timer = window.setTimeout(refresh, 150);
  };
  async function refresh() {
    timer = undefined;
    reading = true;
    dirty = false;
    try {
      const value = await read();
      if (!stopped) publish(value);
    } catch (error) {
      if (!stopped) failed?.(error);
    } finally {
      reading = false;
      if (dirty) invalidate();
    }
  }
  const off = subscribe(invalidate);
  void refresh();
  return () => {
    stopped = true;
    window.clearTimeout(timer);
    off();
  };
}

export function useWorkspaceSummaries(
  client: AutopilotClient,
  botsEnabled: boolean,
  language: Language,
) {
  const en = language === "en";
  // Keep the lightweight subscriptions until the lazy workspace has data and is
  // listening. Its effect cleanup hands ownership back, including on render errors.
  const [autopilotReady, setAutopilotReady] = useState(false);
  const [botReady, setBotReady] = useState(false);
  const [botSummary, setBotSummary] = useState<BotSidebarSummary>({ count: 0, ok: true, status: en ? "Loading…" : "正在读取…" });
  const [autopilotSummary, setAutopilotSummary] = useState(() => summarizeRuns([]));
  useEffect(() => {
    if (autopilotReady || !window.moshi) return;
    return subscribeSummary(client.onAutopilotChanged, async () => {
      const runs = await (window.moshi.autopilotRunStates?.() ?? client.snapshot().then((snapshot) => snapshot.runs));
      return summarizeRuns(runs);
    }, (next) => setAutopilotSummary((prev) => prev.unreadInbox === next.unreadInbox
      && prev.running === next.running && prev.waitingAction === next.waitingAction ? prev : next));
  }, [autopilotReady, client]);
  useEffect(() => {
    if (botReady || !botsEnabled || !window.moshi) return;
    const bot = ipcBotClient();
    return subscribeSummary(bot.onChanged, async () => window.moshi.botConversationNames?.()
      ?? (await bot.snapshot()).conversations.map(({ id, name }) => ({ id, name })), (conversations) => {
      const status = en ? "Saved to local ELO Core" : "已保存到本机 ELO Core";
      setBotSummary((prev) => prev.status === status && prev.count === conversations.length
        && conversations.every(({ id, name }, i) => prev.conversations?.[i]?.id === id && prev.conversations[i].name === name)
        ? prev : { conversations, count: conversations.length, ok: true, status });
    }, () => setBotSummary((prev) => ({ ...prev, ok: false, status: en ? "Failed to load Bot data" : "Bot 数据读取失败" })));
  }, [botReady, botsEnabled, en]);
  return { botSummary, setBotSummary, setBotReady, autopilotSummary, setAutopilotSummary, setAutopilotReady };
}
