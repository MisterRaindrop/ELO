import { useCallback, useMemo } from "react";
import type { Language, TerminalChunk } from "../../../shared/contracts";
import type { SkinResource, SkinTuning } from "../../../shared/skins";
import type { DisplaySettings } from "../display-settings";
import { TerminalView } from "../terminal/TerminalView";
import { resolveTerminalSkin } from "../terminal/terminal-skin";

export function SkinTerminalPreview({ skin, tuning, light, followSkin, settings, language }: {
  skin: SkinResource; tuning: SkinTuning; light: boolean; followSkin: boolean;
  settings: DisplaySettings; language: Language;
}): React.JSX.Element {
  const zh = language === "zh-CN";
  const appearance = useMemo(() => followSkin ? resolveTerminalSkin(skin, tuning, light) : undefined, [skin, tuning, light, followSkin]);
  const subscribeData = useCallback((listener: (chunk: TerminalChunk) => void) => {
    // Local sample output only: no IPC, connection, command or user history.
    listener({ connectionId: "skin-preview", data: [
      "\x1b[48;5;234m\x1b[38;5;109m ~/workspace \x1b[0m  \x1b[48;2;28;28;28m\x1b[38;5;180mmoshi · dev\x1b[0m\r\n",
      "\x1b[36m❯\x1b[0m npm run build\r\n\r\n",
      "\x1b[32m✓\x1b[0m workspace ready\r\n",
      "\x1b[33m●\x1b[0m watch mode · waiting for changes\r\n",
      "\x1b[41;97m WARN \x1b[0m colored alerts stay visible\r\n\r\n",
      zh ? "可选中复制；这里不执行命令。\r\n" : "Select and copy text. Commands do not run here.\r\n",
      "\r\n\x1b[36m❯\x1b[0m ",
    ].join("") });
    return () => undefined;
  }, [zh]);
  return <section className="skin-terminal-demo" aria-label={zh ? "终端效果预览" : "Terminal appearance preview"}>
    <header><span>⌘ &nbsp; {zh ? "示例终端 · 不连接主机" : "Sample terminal · No connection"}</span><span>{followSkin ? (zh ? "终端跟随皮肤" : "Terminal follows skin") : (zh ? "终端使用自己的主题" : "Terminal uses its own theme")}</span></header>
    <TerminalView connectionId="skin-preview" subscribeData={subscribeData} onInput={() => undefined} onResize={() => undefined}
      closeOnUnmount={false} scrollback={100} language={language} colorScheme={light ? "light" : "dark"}
      terminalTheme={settings.terminalTheme} terminalFont={settings.terminalFont} terminalFontSize={settings.terminalFontSize}
      skinAppearance={appearance} />
  </section>;
}
