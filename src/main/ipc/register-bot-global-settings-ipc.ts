import { botGlobalChannels } from "../../shared/settings/bot-global-channels";
import type { CoreSettings } from "../../shared/execution-contracts";
import type { ExecutionStore } from "../executions/ExecutionStore";

/** Composed into the execution/Bot registrar, sharing its existing trusted-window checks. */
export function botGlobalSettingsHandlers(
  store: Pick<ExecutionStore, "settings" | "saveSettings">,
  afterSave?: (settings: CoreSettings) => void,
) {
  return {
    [botGlobalChannels.settingsGet]: () => store.settings(),
    [botGlobalChannels.settingsSave]: (input: unknown) => {
      const saved = store.saveSettings(input);
      afterSave?.(saved);
      return saved;
    },
  };
}
