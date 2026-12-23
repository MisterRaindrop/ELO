import { describe, expect, it, vi } from "vitest";
import type { WebContents } from "electron";
import { installDesktopNavigationGuard } from "./desktop-navigation";

describe("main window navigation", () => {
  it("blocks same-window external pages and opens only approved main-frame links outside Electron", async () => {
    const listeners = new Map<string, (event: { url: string; isMainFrame: boolean; preventDefault(): void }) => void>();
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const contents = {
      setWindowOpenHandler: vi.fn(),
      on: vi.fn((channel: string, listener: (event: { url: string; isMainFrame: boolean; preventDefault(): void }) => void) => listeners.set(channel, listener)),
    } as unknown as WebContents;
    installDesktopNavigationGuard(contents, "file:///Applications/Moshi/renderer/index.html", openExternal);
    const navigate = listeners.get("will-frame-navigate")!;
    const allowed = { url: "file:///Applications/Moshi/renderer/index.html", isMainFrame: true, preventDefault: vi.fn() };
    navigate(allowed);
    expect(allowed.preventDefault).not.toHaveBeenCalled();
    const external = { url: "https://example.com/docs", isMainFrame: true, preventDefault: vi.fn() };
    navigate(external);
    expect(external.preventDefault).toHaveBeenCalledOnce();
    expect(openExternal).toHaveBeenCalledWith(external.url);
    const subframe = { url: "https://example.com/iframe", isMainFrame: false, preventDefault: vi.fn() };
    navigate(subframe);
    expect(subframe.preventDefault).toHaveBeenCalledOnce();
    expect(openExternal).toHaveBeenCalledTimes(1);
    const file = { url: "file:///Users/me/.ssh/id_ed25519", isMainFrame: true, preventDefault: vi.fn() };
    navigate(file);
    expect(file.preventDefault).toHaveBeenCalledOnce();
    expect(openExternal).toHaveBeenCalledTimes(1);
    const redirected = { url: "https://example.com/redirected", isMainFrame: true, preventDefault: vi.fn() };
    listeners.get("will-redirect")?.(redirected);
    expect(redirected.preventDefault).toHaveBeenCalledOnce();
    expect(openExternal).toHaveBeenCalledWith(redirected.url);
    const fallback = { url: "https://example.com/", isMainFrame: true, preventDefault: vi.fn() };
    listeners.get("will-navigate")!(fallback);
    expect(fallback.preventDefault).toHaveBeenCalledOnce();
    expect(contents.setWindowOpenHandler).toHaveBeenCalledOnce();
  });
});
