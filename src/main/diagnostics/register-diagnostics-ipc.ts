import { localPerformance } from "../health/local-performance";
import { extname, isAbsolute } from "node:path";
import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from "electron";
import { z } from "zod";
import { diagnosticsChannels, type DiagnosticsExportRequest, type DiagnosticsExportResult } from "../../shared/custom-agents";
import { collectDiagnosticBundle, exportDiagnosticBundle, formatDiagnosticBundle, type DiagnosticOptions } from "./DiagnosticBundleService";

type Format = DiagnosticsExportResult["format"];
type ChooseSavePath = (defaultFileName: string, format: Format) => Promise<string | undefined | null>;

const request = z.strictObject({
  format: z.enum(["json", "markdown"]).optional(),
  cwd: z.string().max(4096).refine((path) => isAbsolute(path) && !/[\u0000-\u001f\u007f]/u.test(path)
    && !path.split(/[\\/]/u).includes("..")).optional(),
});
const extensions = { json: ["json"], markdown: ["md", "markdown"] };

async function chooseNativeSavePath(event: IpcMainInvokeEvent, defaultPath: string, format: Format): Promise<string | undefined> {
  const options = { defaultPath, filters: [{ name: format === "json" ? "JSON" : "Markdown", extensions: extensions[format] }] };
  const owner = BrowserWindow.fromWebContents(event.sender);
  const result = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
  return result.canceled ? undefined : result.filePath;
}

export function registerDiagnosticsIpc({
  trustedSender, chooseSavePath, diagnosticOptions,
}: {
  trustedSender: (event: IpcMainInvokeEvent) => boolean;
  chooseSavePath?: ChooseSavePath;
  diagnosticOptions?: DiagnosticOptions;
}): () => void {
  ipcMain.handle(diagnosticsChannels.localPerformance, (event) => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !trustedSender(event)) {
      throw new Error("Untrusted diagnostics request");
    }
    return localPerformance.snapshot();
  });
  ipcMain.handle(diagnosticsChannels.export, async (event, value: unknown, ...extra: unknown[]): Promise<DiagnosticsExportResult> => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !trustedSender(event)) {
      throw new Error("Untrusted diagnostics export request");
    }
    const parsed = request.safeParse(value === undefined ? {} : value);
    if (!parsed.success || extra.length) throw new Error("Invalid diagnostics export request");
    const { format = "markdown", cwd }: DiagnosticsExportRequest = parsed.data;
    const extension = extensions[format][0];
    const defaultFileName = `elo-diagnostics.${extension}`;
    const selected = await (chooseSavePath
      ? chooseSavePath(defaultFileName, format)
      : chooseNativeSavePath(event, defaultFileName, format));
    if (!selected) return { canceled: true, format, summary: "" };

    const selectedExtension = extname(selected).toLowerCase();
    if (!isAbsolute(selected) || (selectedExtension && !extensions[format].includes(selectedExtension.slice(1)))) {
      throw new Error(`Select an absolute diagnostics file path with a .${extension} extension`);
    }
    const filePath = selectedExtension ? selected : `${selected}.${extension}`;
    const bundle = await collectDiagnosticBundle({ ...diagnosticOptions, ...(cwd === undefined ? {} : { cwd }) });
    const summary = formatDiagnosticBundle(bundle, format);
    await exportDiagnosticBundle(bundle, filePath);
    return { filePath, format, summary };
  });
  return () => {
    ipcMain.removeHandler(diagnosticsChannels.localPerformance);
    ipcMain.removeHandler(diagnosticsChannels.export);
  };
}
