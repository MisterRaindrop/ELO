import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diagnosticsChannels } from "../../shared/custom-agents";
import { registerDiagnosticsIpc } from "./register-diagnostics-ipc";

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: vi.fn() },
  dialog: { showSaveDialog: vi.fn() },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
}));

const frame = {};
const mainEvent = { sender: { mainFrame: frame }, senderFrame: frame } as IpcMainInvokeEvent;

function exportHandler() {
  const registration = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === diagnosticsChannels.export);
  if (!registration) throw new Error("Missing diagnostics export handler");
  return registration[1];
}

describe("registerDiagnosticsIpc", () => {
  let directory: string;
  let logFile: string;

  beforeEach(async () => {
    vi.resetAllMocks();
    directory = await mkdtemp(join(tmpdir(), "elo-diagnostics-ipc-"));
    logFile = join(directory, "application.log");
    await writeFile(logFile, "Application started\nAPI_TOKEN=unpublished-secret\nConnect to 192.0.2.8\n");
    await writeFile(join(directory, "elo.yaml"), "version: 1\nname: Diagnostics IPC\n");
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it.each([["json", "json"], ["markdown", "md"]] as const)("exports a redacted %s report and returns the same content", async (format, extension) => {
    const filePath = join(directory, `report.${extension}`);
    const chooseSavePath = vi.fn(async () => filePath);
    registerDiagnosticsIpc({ trustedSender: () => true, chooseSavePath,
      diagnosticOptions: { dataDirectory: directory, logFile, env: { PATH: "", API_TOKEN: "unpublished-secret" } } });

    const result = await exportHandler()(mainEvent, { format, cwd: directory });
    const content = await readFile(filePath, "utf8");
    expect(chooseSavePath).toHaveBeenCalledWith(`elo-diagnostics.${extension}`, format);
    expect(result).toEqual({ filePath, format, summary: content });
    expect(content).toContain("Application started");
    expect(content).toContain("[ip]");
    expect(content).not.toContain("unpublished-secret");
    expect(content).not.toContain("192.0.2.8");
    if (format === "json") expect(JSON.parse(content)).toMatchObject({ projectContract: "valid" });
    else expect(content).toContain("# ELO diagnostics");
  });

  it("restricts the in-memory performance counters to trusted main frames and never opens a file", async () => {
    const chooseSavePath = vi.fn();
    const dispose = registerDiagnosticsIpc({ trustedSender: event => event === mainEvent, chooseSavePath });
    const read = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === diagnosticsChannels.localPerformance)![1];
    expect(() => read({ ...mainEvent })).toThrow("Untrusted");
    expect(() => read({ ...mainEvent, senderFrame: null })).toThrow("Untrusted");
    expect(read(mainEvent)).toMatchObject({ eventLoop: { samples: 0 }, sql: {}, ipc: {}, recent: [] });
    expect(chooseSavePath).not.toHaveBeenCalled();
    dispose();
    expect(ipcMain.removeHandler).toHaveBeenCalledWith(diagnosticsChannels.localPerformance);
  });

  it("uses Markdown by default and adds the extension when omitted", async () => {
    registerDiagnosticsIpc({ trustedSender: () => true, chooseSavePath: async () => join(directory, "report"),
      diagnosticOptions: { cwd: directory, dataDirectory: directory, env: { PATH: "" } } });
    const filePath = join(directory, "report.md");
    await expect(exportHandler()(mainEvent)).resolves.toMatchObject({ filePath, format: "markdown" });
    expect(await readFile(filePath, "utf8")).toContain("# ELO diagnostics");
  });

  it("returns cancellation with an empty summary and leaves the directory alone", async () => {
    const before = await readdir(directory);
    const chooseSavePath = vi.fn(async () => undefined);
    registerDiagnosticsIpc({ trustedSender: () => true, chooseSavePath });
    await expect(exportHandler()(mainEvent, { format: "json" })).resolves.toEqual({ canceled: true, format: "json", summary: "" });
    expect(await readdir(directory)).toEqual(before);
  });

  it("uses the native save dialog by default and unregisters on disposal", async () => {
    const owner = {} as BrowserWindow;
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(owner);
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: true, filePath: "" });
    const dispose = registerDiagnosticsIpc({ trustedSender: () => true });

    await expect(exportHandler()(mainEvent, {})).resolves.toEqual({ canceled: true, format: "markdown", summary: "" });
    expect(BrowserWindow.fromWebContents).toHaveBeenCalledWith(mainEvent.sender);
    expect(dialog.showSaveDialog).toHaveBeenCalledWith(owner, { defaultPath: "elo-diagnostics.md",
      filters: [{ name: "Markdown", extensions: ["md", "markdown"] }] });
    dispose();
    expect(ipcMain.removeHandler).toHaveBeenCalledWith(diagnosticsChannels.export);
  });

  it("rejects unrelated payload fields, invalid paths and untrusted callers before opening a dialog", async () => {
    const trustedSender = vi.fn(() => true);
    const chooseSavePath = vi.fn();
    registerDiagnosticsIpc({ trustedSender, chooseSavePath });
    const invoke = exportHandler();
    const child = { ...mainEvent, senderFrame: {} } as IpcMainInvokeEvent;
    await expect(invoke(child)).rejects.toThrow("Untrusted diagnostics export request");
    trustedSender.mockReturnValueOnce(false);
    await expect(invoke(mainEvent)).rejects.toThrow("Untrusted diagnostics export request");
    for (const value of [null, [], { format: "html" }, { cwd: "relative" }, { cwd: directory + "/../other" },
      { cwd: directory + "\0" }, { filePath: logFile }, { logFile }]) {
      await expect(invoke(mainEvent, value)).rejects.toThrow("Invalid diagnostics export request");
    }
    await expect(invoke(mainEvent, {}, 1)).rejects.toThrow("Invalid diagnostics export request");
    expect(chooseSavePath).not.toHaveBeenCalled();
  });

  it("rejects an incompatible extension and preserves an existing file", async () => {
    const filePath = join(directory, "existing.json");
    await writeFile(filePath, "save me");
    registerDiagnosticsIpc({ trustedSender: () => true, chooseSavePath: async () => filePath,
      diagnosticOptions: { cwd: directory, dataDirectory: directory, env: { PATH: "" } } });
    await expect(exportHandler()(mainEvent)).rejects.toThrow(".md extension");
    await expect(exportHandler()(mainEvent, { format: "json" })).rejects.toMatchObject({ code: "EEXIST" });
    await expect(readFile(filePath, "utf8")).resolves.toBe("save me");
  });
});
