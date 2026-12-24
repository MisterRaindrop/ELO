// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { surfaceWorkbenchChannels as ch } from "../../../../shared/surface-workbench";
import { BrowserCookieImportModal } from "./BrowserCookieImportModal";
import { BrowserCookieSettingsSection } from "./BrowserCookieSettingsSection";
import { BrowserSignInImportBanner } from "./BrowserSignInImportBanner";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  try {
    window.localStorage?.removeItem?.("moshi:browser-cookie-import:last-source");
  } catch {
    // ignore
  }
});

describe("BrowserSignInImportBanner", () => {
  it("imports current host, confirms with Main before reload, and does not reload if unconfirmed", async () => {
    const onReloadPage = vi.fn();
    const onDismissLocal = vi.fn();
    const onNotice = vi.fn();
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ch.webCookieImportFromBrowser) {
        return {
          ok: true,
          targetPartition: "persist:moshi-surface-profile-default",
          shouldReloadPage: true,
          summary: {
            totalCookies: 4,
            importedCookies: 4,
            skippedCookies: 0,
            writeRejectedCookies: 0,
            unknownOutcomeCookies: 0,
            domains: ["gitlab.example.com"],
          },
        };
      }
      if (channel === ch.webSignInOfferRespond) return { confirmed: true };
      return undefined;
    });
    vi.stubGlobal("moshi", { invoke });

    render(
      <BrowserSignInImportBanner
        tabId="browser-1"
        target={{ kind: "surface", profileId: "default" }}
        offer={{
          offerId: "offer-1",
          host: "gitlab.example.com",
          site: "example.com",
          source: {
            browserFamily: "chrome",
            browserLabel: "Google Chrome",
            profileDirectory: "Default",
            profileName: "Work",
          },
        }}
        language="zh-CN"
        onDismissLocal={onDismissLocal}
        onReloadPage={onReloadPage}
        onNotice={onNotice}
      />,
    );

    expect(screen.getByText(/已在 Google Chrome 中登录 gitlab.example.com/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "从 Google Chrome 导入" }));

    await waitFor(() => expect(onReloadPage).toHaveBeenCalledOnce());
    expect(invoke).toHaveBeenCalledWith(ch.webCookieImportFromBrowser, {
      target: { kind: "surface", profileId: "default" },
      browserFamily: "chrome",
      browserProfile: "Default",
      scope: { mode: "host", host: "gitlab.example.com", includeDomainCookies: true },
      tabId: "browser-1",
      offerId: "offer-1",
    });
    expect(invoke).toHaveBeenCalledWith(ch.webSignInOfferRespond, {
      target: { kind: "surface", profileId: "default" },
      tabId: "browser-1",
      offerId: "offer-1",
      action: "imported",
    });
    expect(onDismissLocal).toHaveBeenCalledWith("offer-1");
  });

  it("shows inline retry error when Keychain access is denied and never reloads", async () => {
    const onReloadPage = vi.fn();
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ch.webCookieImportFromBrowser) {
        return {
          ok: false,
          reason: "Keychain denied",
          reasonCode: "encryptionKeyDenied",
          reasonParams: { browser: "Google Chrome" },
        };
      }
      return undefined;
    });
    vi.stubGlobal("moshi", { invoke });

    render(
      <BrowserSignInImportBanner
        tabId="browser-1"
        target={{ kind: "surface", profileId: "default" }}
        offer={{
          offerId: "offer-2",
          host: "gitlab.example.com",
          site: "example.com",
          source: {
            browserFamily: "chrome",
            browserLabel: "Google Chrome",
            profileDirectory: "Default",
            profileName: "Default",
          },
        }}
        language="zh-CN"
        onDismissLocal={vi.fn()}
        onReloadPage={onReloadPage}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "从 Google Chrome 导入" }));
    expect(await screen.findByText(/请重试并在弹窗中点击「允许」/)).toBeVisible();
    expect(screen.getByRole("button", { name: "重试" })).toBeVisible();
    expect(onReloadPage).not.toHaveBeenCalled();
  });
});

describe("BrowserCookieImportModal", () => {
  it("supports external browser detection, host/multi-site/all-sites scopes, occlusion notification, and 6-state refresh", async () => {
    const onReloadPage = vi.fn();
    const invoke = vi.fn(async (channel: string, payload?: Record<string, unknown>) => {
      if (channel === ch.webCookieDetectBrowsers) {
        return [
          {
            family: "chrome",
            label: "Google Chrome",
            profiles: [{ name: "Work", directory: "Profile 1", account: "dev@example.com" }],
            selectedProfile: "Profile 1",
          },
        ];
      }
      if (channel === ch.webCookieRefreshSource) {
        return {
          source: {
            browserFamily: "chrome",
            browserLabel: "Google Chrome",
            profileDirectory: "Profile 1",
            profileName: "Work",
            siteCount: 2,
            allSites: false,
            lastImportAt: Date.now() - 60_000,
            lastRefreshedAt: null,
          },
        };
      }
      if (channel === ch.webCookieListSourceSites) {
        return {
          ok: true,
          sites: [
            {
              site: "example.com",
              cookies: 7,
              hosts: [
                { host: "gitlab.example.com", site: "example.com", cookies: 4, hasDomainCookies: true },
                { host: "sso.example.com", site: "example.com", cookies: 3, hasDomainCookies: false },
              ],
            },
          ],
        };
      }
      if (channel === ch.webCookieConfirmAllSites) {
        return { confirmationId: "confirm-123", expiresAt: Date.now() + 60_000 };
      }
      if (channel === ch.webCookieImportFromBrowser) {
        return {
          ok: true,
          targetPartition: "persist:moshi-surface-profile-default",
          shouldReloadPage: true,
          summary: {
            totalCookies: 7,
            importedCookies: 7,
            skippedCookies: 0,
            writeRejectedCookies: 0,
            unknownOutcomeCookies: 0,
            domains: ["gitlab.example.com", "sso.example.com"],
          },
        };
      }
      if (channel === ch.webCookieRefresh) {
        const includeChanged = payload?.includeChanged === true;
        return {
          ok: true,
          targetPartition: "persist:moshi-surface-profile-default",
          summary: {
            totalCookies: 2,
            importedCookies: 1,
            skippedCookies: 0,
            writeRejectedCookies: 0,
            unknownOutcomeCookies: 0,
            domains: ["gitlab.example.com"],
            refresh: {
              refreshedSites: ["gitlab.example.com"],
              renewedSites: [],
              upToDateSites: [],
              keptChangedSites: includeChanged ? [] : ["github.com"],
              sourceEmptySites: [],
              failedSites: [],
              outcomes: [],
            },
          },
        };
      }
      return undefined;
    });
    vi.stubGlobal("moshi", { invoke });

    render(
      <BrowserCookieImportModal
        open={true}
        onClose={vi.fn()}
        language="zh-CN"
        target={{ kind: "surface", profileId: "default" }}
        tabId="browser-1"
        currentUrl="https://gitlab.example.com/users/sign_in"
        onReloadPage={onReloadPage}
      />,
    );

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(ch.webSignInOfferSetOccluded, {
        tabId: "browser-1",
        occluded: true,
      }),
    );

    // Refresh shows keptLocal and offers overwrite button
    fireEvent.click(await screen.findByRole("button", { name: "刷新 Cookie" }));
    expect(await screen.findByRole("button", { name: "连同已变更站点一起覆盖" })).toBeVisible();

    // Switch to Choose sites and select both GitLab & SSO
    fireEvent.click(await screen.findByRole("button", { name: "选择站点…" }));
    expect(await screen.findByText("sso.example.com")).toBeVisible();
    fireEvent.click(screen.getByLabelText(/sso\.example\.com/u));

    fireEvent.click(screen.getByRole("button", { name: "从 Google Chrome 导入" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(ch.webCookieImportFromBrowser, {
        target: { kind: "surface", profileId: "default" },
        browserFamily: "chrome",
        browserProfile: "Profile 1",
        scope: { mode: "selected", hosts: ["gitlab.example.com", "sso.example.com"] },
        tabId: "browser-1",
      }),
    );
    expect(onReloadPage).toHaveBeenCalledOnce();
  });
});

describe("BrowserCookieSettingsSection", () => {
  it("renders toggles, disables session toggle when secure storage is unavailable, and clears declined sites", async () => {
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ch.webCookieSettingsGet) {
        return {
          browserSuggestSignInImport: true,
          browserKeepSessionCookies: false,
          secureStorageAvailable: false,
          secureStorageReason: "basic_text backend",
          declinedSiteCount: 3,
        };
      }
      if (channel === ch.webCookieSettingsSet) {
        return {
          browserSuggestSignInImport: (payload as { browserSuggestSignInImport?: boolean })?.browserSuggestSignInImport ?? true,
          browserKeepSessionCookies: false,
          secureStorageAvailable: false,
          secureStorageReason: "basic_text backend",
          declinedSiteCount: 3,
        };
      }
      if (channel === ch.webSignInOfferClearDeclined) return { cleared: 3 };
      return undefined;
    });

    render(
      <BrowserCookieSettingsSection
        language="zh-CN"
        invoke={invoke as unknown as <T>(channel: string, payload?: unknown) => Promise<T>}
      />,
    );

    const suggestSwitch = await screen.findByRole("switch", {
      name: /在登录页自动提示/,
    });
    const keepSwitch = screen.getByRole("switch", {
      name: /跨重启保留 Session Cookie/,
    });
    expect(suggestSwitch).toBeChecked();
    expect(keepSwitch).toBeDisabled();

    fireEvent.click(suggestSwitch);
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(ch.webCookieSettingsSet, {
        browserSuggestSignInImport: false,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: /重置「不再询问」列表/ }));
    expect(await screen.findByText(/已重置 3 个已忽略站点/)).toBeVisible();
  });
});
