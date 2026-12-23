import { useEffect, useMemo, useState } from "react";
import type { BotRecord } from "../../../shared/bot-contracts";
import type { Language } from "../../../shared/contracts";
import type { BotClient } from "../bot/bot-client";
import { buildBotSettingsEntries } from "../bot/settings/bot-settings-navigation";

/** Read the current Core snapshot only while Settings is mounted. Later reads win. */
export function useSettingsBots(client: BotClient | undefined, language: Language) {
  const [state, setState] = useState<{ bots: BotRecord[]; loaded: boolean; error: boolean }>({ bots: [], loaded: false, error: false });
  useEffect(() => {
    setState({ bots: [], loaded: false, error: false });
    if (!client) return;
    let live = true;
    let generation = 0;
    const read = (): void => {
      const current = ++generation;
      void client.snapshot().then((snapshot) => {
        if (live && current === generation) setState({ bots: snapshot?.bots ?? [], loaded: true, error: false });
      }, () => {
        if (live && current === generation) setState((previous) => ({ ...previous, loaded: true, error: true }));
      });
    };
    const off = client.onChanged(read);
    read();
    return () => { live = false; off(); };
  }, [client]);
  const entries = useMemo(() => buildBotSettingsEntries({
    bots: state.bots, client, language,
    onDeleted: (id) => setState((previous) => ({ ...previous, bots: previous.bots.filter((bot) => bot.id !== id) })),
  }), [state.bots, client, language]);
  return { ...state, entries };
}
