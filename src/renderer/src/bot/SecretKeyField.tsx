import { useState } from "react";
import { botChannels } from "../../../shared/bot-contracts";
import type { Language } from "../../../shared/contracts";
import type { BotClient } from "./bot-client";

export type SecretsUpdate = React.Dispatch<React.SetStateAction<Record<string, boolean>>>;

/** One API key in the Keychain (`agentSecretIds`): whether it is set, a field to replace it, and 清除. The key never comes back. */
export function KeyField({ client, secretId, label, ariaLabel, hint, agentSecrets, onChange, language = "zh-CN" }: {
  client: BotClient; secretId: string; label: string; ariaLabel?: string; hint?: string;
  agentSecrets: Record<string, boolean>; onChange: SecretsUpdate;
  language?: Language;
}): React.JSX.Element {
  const zh = language === "zh-CN";
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const saved = Boolean(agentSecrets[secretId]);
  const act = (work: () => Promise<unknown>, next: boolean): void => {
    setError("");
    void work().then(() => onChange((current) => ({ ...current, [secretId]: next }))).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)));
  };
  return (
    <>
      <label className="settings-core__field">
        <span>{label}<em>{saved ? zh ? "已保存" : "Saved" : zh ? "未设置" : "Not set"}</em></span>
        <input type="password" autoComplete="off" aria-label={ariaLabel ?? label} placeholder={saved ? zh ? "输入新的密钥以替换" : "Enter a replacement key" : "sk-…"} value={key} onChange={(event) => setKey(event.target.value)} />
        {hint ? <small>{hint}</small> : null}
      </label>
      <div className="settings-core__actions">
        <button type="button" className="settings-core__button" disabled={!key.trim()} onClick={() => act(async () => {
          await client.invoke(botChannels.agentSecretSet, { agentId: secretId, secret: key.trim() });
          setKey("");
        }, true)}>{zh ? "保存密钥" : "Save key"}</button>
        {saved ? <button type="button" className="settings-core__button" onClick={() => act(() => client.invoke(botChannels.agentSecretClear, { agentId: secretId }), false)}>{zh ? "清除" : "Clear"}</button> : null}
      </div>
      {error ? <p className="settings-core__status settings-core__status--error" role="alert">{error}</p> : null}
    </>
  );
}

