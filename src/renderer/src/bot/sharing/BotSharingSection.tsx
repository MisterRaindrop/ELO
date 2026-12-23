// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/renderer/src/components/bots/settings-view/BotSharingPage.tsx and BotSharedFromLine.tsx:
// in a Bot's settings, where an imported Bot came from ("来自文件 … · 署名 · 11 月 20 日"), its last
// export, Export…, and the computer it works on.
import { useEffect, useState } from "react";
import { BOT_IMPORT_APP_LABELS, botShareChannels, type BotSharedFrom, type BotSharingStatus } from "../../../../shared/bot-package";
import type { Language } from "../../../../shared/contracts";
import { activeLanguage, localeTag } from "../../locale";
import type { BotClient } from "../bot-client";
import { BotComputerPicker } from "./BotComputerPicker";
import { ExportBotDialog } from "./ExportBotDialog";
import "./bot-sharing.css";

const day = (iso: string | undefined, language?: Language): string | undefined => iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toLocaleDateString(localeTag(language), { month: "long", day: "numeric" }) : undefined;

/** "来自文件 发布检查.moshibot · 署名：小王 · 11月20日导出": a long name truncates, the rest stays whole. */
export function BotSharedFromLine({ from, language }: { from: BotSharedFrom; language?: Language }): React.JSX.Element {
  const lang = activeLanguage(language);
  const en = lang === "en";
  const where = from.source === "package"
    ? (en ? `From file ${from.place}` : `来自文件 ${from.place}`)
    : (en ? `From ${BOT_IMPORT_APP_LABELS[from.source]} (${from.place})` : `来自 ${BOT_IMPORT_APP_LABELS[from.source]}（${from.place}）`);
  const exportedDay = day(from.exportedAt, lang);
  const importedDay = day(from.importedAt, lang) ?? "";
  const rest = en
    ? [from.name ? `Originally ${from.name}` : undefined, from.sharedBy ? `By ${from.sharedBy}` : undefined, exportedDay ? `Exported ${exportedDay}` : undefined, importedDay ? `Imported ${importedDay}` : "Imported"].filter(Boolean)
    : [from.name ? `原名 ${from.name}` : undefined, from.sharedBy ? `署名：${from.sharedBy}` : undefined, exportedDay ? `${exportedDay}导出` : undefined, `${importedDay}导入`].filter(Boolean);
  return (
    <p className="bot-shared-from" aria-label={en ? "Source" : "来源"}>
      <span className="bot-shared-from__where" title={where}>{where}</span>
      <span className="bot-shared-from__rest">{rest.map((part) => ` · ${part}`).join("")}</span>
    </p>
  );
}

export function BotSharingSection({ client, botId, language }: { client: Pick<BotClient, "invoke">; botId: string; language?: Language }): React.JSX.Element {
  const lang = activeLanguage(language);
  const en = lang === "en";
  const [status, setStatus] = useState<BotSharingStatus>();
  const [exporting, setExporting] = useState(false);
  const [reads, setReads] = useState(0);

  useEffect(() => {
    let live = true;
    void Promise.resolve().then(() => client.invoke<BotSharingStatus>(botShareChannels.status, { botId })).then((value) => { if (live) setStatus(value); }, () => undefined);
    return () => { live = false; };
  }, [client, botId, reads]);

  const last = status?.exports[0];
  return (
    <>
      <BotComputerPicker client={client} botId={botId} language={lang} />
      <fieldset className="bot-host-picker bot-sharing-section">
        <legend>{en ? "Sharing" : "分享"}</legend>
        {status?.sharedFrom ? <BotSharedFromLine from={status.sharedFrom} language={lang} /> : null}
        <div className="bot-sharing-section__row">
          <small>{last
            ? (en ? `Last export: ${last.fileName} (${day(last.at, lang) ?? ""})` : `上次导出：${last.fileName}（${day(last.at, lang) ?? ""}）`)
            : (en ? "Export as a file to import on another Mac. Keys and login credentials are never included." : "导出成一个文件，在另一台 Mac 上导入。密钥和登录信息不会带上。")}</small>
          <button type="button" onClick={() => setExporting(true)}>{en ? "Export…" : "导出…"}</button>
        </div>
      </fieldset>
      {exporting ? <ExportBotDialog client={client} botId={botId} language={lang} onClose={() => { setExporting(false); setReads((count) => count + 1); }} /> : null}
    </>
  );
}
