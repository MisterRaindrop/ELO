import { useCallback } from "react";
import type { Language } from "../../../../shared/contracts";
import { BotConnectorsPanel } from "../../connectors/BotConnectorsPanel";
import type { BotClient } from "../bot-client";
export function BotAccessSettings({ botId, client, language, section }: { botId: string; client: BotClient; language?: Language; section: "connectors" | "who-can-ask" }): React.JSX.Element {
  const invoke = useCallback(<T,>(channel: string, payload?: unknown) => client.invoke<T>(channel, payload), [client]);
  return <BotConnectorsPanel key={`${botId}:${section}`} botId={botId} language={language} invoke={invoke} section={section} />;
}
