import { describe, expect, it, vi } from "vitest";
import { isTrustedMainWindowEvent, isTrustedRendererUrl, sendToTrustedRenderer, trustedRendererEntry } from "./trusted-renderer";

describe("desktop renderer trust boundary", () => {
  it("allows only the configured loopback development entry, including hash routes", () => {
    const entry = trustedRendererEntry("http://127.0.0.1:5173/", "/unused/index.html");
    expect(isTrustedRendererUrl("http://127.0.0.1:5173/#/settings", entry)).toBe(true);
    for (const url of ["https://example.com/", "http://127.0.0.1:5174/", "http://localhost:5173/", "http://127.0.0.1:5173/other", "file:///tmp/index.html"]) {
      expect(isTrustedRendererUrl(url, entry)).toBe(false);
    }
    expect(() => trustedRendererEntry("https://example.com/", "/unused/index.html")).toThrow("Untrusted renderer");
  });
  it("allows only the actual main frame of the main window at the packaged entry", () => {
    const entry = trustedRendererEntry(undefined, "/Applications/Moshi.app/Contents/renderer/index.html");
    const mainFrame = { url: entry };
    const contents = { mainFrame, getURL: () => entry };
    const window = { webContents: contents };
    expect(isTrustedMainWindowEvent({ sender: contents, senderFrame: mainFrame }, window, entry)).toBe(true);
    expect(isTrustedMainWindowEvent({ sender: contents, senderFrame: { url: entry } }, window, entry)).toBe(false);
    expect(isTrustedMainWindowEvent({ sender: contents, senderFrame: mainFrame }, { webContents: {} }, entry)).toBe(false);
    const foreign = { mainFrame: { url: "https://example.com/" }, getURL: () => "https://example.com/" };
    expect(isTrustedMainWindowEvent({ sender: foreign, senderFrame: foreign.mainFrame }, { webContents: foreign }, entry)).toBe(false);
  });
  it("only sends catalog updates to a live trusted document and tolerates window teardown", () => {
    const entry = "http://127.0.0.1:5173/";
    const contents = { getURL: () => entry, mainFrame: { url: entry }, isDestroyed: () => false, send: vi.fn() };
    const win = { isDestroyed: () => false, webContents: contents };
    const push = () => sendToTrustedRenderer(win, entry, "bot:model-options-updated", []);
    push();
    expect(contents.send).toHaveBeenCalledExactlyOnceWith("bot:model-options-updated", []);
    contents.mainFrame.url = "https://example.com/";
    push();
    contents.mainFrame.url = entry;
    contents.getURL = () => "https://example.com/";
    push();
    contents.getURL = () => entry;
    contents.isDestroyed = () => true;
    push();
    expect(contents.send).toHaveBeenCalledOnce();
    contents.isDestroyed = () => false;
    contents.send.mockImplementationOnce(() => { throw Error("frame detached"); });
    expect(push).not.toThrow();
  });
});
