import { useCallback, useEffect, useState } from "react";
import { ipcChannels } from "../../../shared/contracts";
import { emptySkinLibrary, parseSkinLibrary, type SkinLibrary, type SkinPack, type SkinSettings } from "../../../shared/skins";

export function useSkinLibrary() {
  const [library, setLibrary] = useState<SkinLibrary>(emptySkinLibrary);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    void window.moshi.invoke(ipcChannels.skinGet).then((result) => {
      if (!cancelled && result) setLibrary(parseSkinLibrary(result));
    }).catch((reason: unknown) => { if (!cancelled) setError(String(reason)); })
      .finally(() => { if (!cancelled) setReady(true); });
    return () => { cancelled = true; };
  }, []);
  const mutate = useCallback(async (channel: string, value: unknown): Promise<SkinLibrary> => {
    const next = parseSkinLibrary(await window.moshi.invoke(channel, value));
    setLibrary(next); setError(""); return next;
  }, []);
  return {
    library, ready, error,
    apply: (settings: SkinSettings) => mutate(ipcChannels.skinApply, settings),
    importSkin: (pack: SkinPack) => mutate(ipcChannels.skinImport, pack),
    remove: (id: string) => mutate(ipcChannels.skinRemove, id),
    exportSkin: (pack: SkinPack) => window.moshi.invoke<boolean>(ipcChannels.skinExport, pack),
  };
}
export type SkinController = ReturnType<typeof useSkinLibrary>;
