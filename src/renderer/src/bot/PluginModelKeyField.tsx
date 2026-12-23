import { useEffect, useRef, useState } from "react";
import { pluginModelChannels } from "../../../shared/settings/plugin-model-channels";
import type { BotClient } from "./bot-client";
import type { SecretsUpdate } from "./SecretKeyField";
import type { PluginModelCopy } from "./plugin-model-copy";

/** Only a newly typed replacement is sent to main; stored keys never come back. */
export function PluginModelKeyField({ client, secretId, label, saved, onChange, onCommitted, t }: {
  client: BotClient; secretId: string; label: string; saved: boolean;
  onChange: SecretsUpdate; onCommitted(): void; t: PluginModelCopy;
}): React.JSX.Element {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const update = async (clear: boolean): Promise<void> => {
    const secret = key.trim();
    setKey("");
    setBusy(true);
    setFailed(false);
    try {
      await client.invoke(clear ? pluginModelChannels.agentSecretClear : pluginModelChannels.agentSecretSet,
        { agentId: secretId, ...(clear ? {} : { secret }) });
      onChange((current) => ({ ...current, [secretId]: !clear }));
      if (mounted.current) onCommitted();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return <>
    <label className="settings-core__field">
      <span>{label}<em>{saved ? t.saved : t.unset}</em></span>
      <input type="password" autoComplete="off" spellCheck={false} aria-label={label} value={key} disabled={busy}
        placeholder={saved ? t.replacePlaceholder : "sk-…"} onChange={(event) => setKey(event.target.value)} />
    </label>
    <div className="settings-core__actions">
      <button type="button" className="settings-core__button" disabled={busy || !key.trim()} onClick={() => void update(false)}>{saved ? t.replace : t.save}</button>
      {saved ? <button type="button" className="settings-core__button" disabled={busy} onClick={() => void update(true)}>{t.clear}</button> : null}
    </div>
    {failed ? <p role="alert">{t.keyError}</p> : null}
  </>;
}
