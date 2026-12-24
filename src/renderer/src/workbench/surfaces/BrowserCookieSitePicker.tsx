// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { useEffect, useMemo, useState } from "react";
import type { Language } from "../../../../shared/contracts";
import { MAX_COOKIE_IMPORT_HOSTS } from "../../../../shared/browser-cookies/sites";
import type {
  BrowserCookieSourceSiteGroup,
  BrowserCookieSourceSitesResult,
  ExternalBrowserFamily,
} from "../../../../shared/browser-cookies/types";
import { surfaceWorkbenchChannels as ch } from "../../../../shared/surface-workbench";
import { browserCookieCopy, formatCookieFailureMessage } from "./browser-cookie-copy";

export type PickerScopeState =
  | { mode: "host"; host: string; includeDomainCookies: boolean }
  | { mode: "selected"; hosts: string[] }
  | { mode: "all"; confirmed: boolean };

type SiteListState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; sites: BrowserCookieSourceSiteGroup[] }
  | { status: "error"; message: string };

const MAX_LISTED_SITES = 100;

export interface BrowserCookieSitePickerProps {
  language: Language;
  browserFamily: ExternalBrowserFamily;
  browserLabel: string;
  browserProfile: string;
  currentHost: string | null;
  scope: PickerScopeState;
  onScopeChange: (next: PickerScopeState) => void;
  disabled: boolean;
}

export function BrowserCookieSitePicker({
  language,
  browserFamily,
  browserLabel,
  browserProfile,
  currentHost,
  scope,
  onScopeChange,
  disabled,
}: BrowserCookieSitePickerProps): React.JSX.Element {
  const t = browserCookieCopy[language];
  const [query, setQuery] = useState("");
  const [list, setList] = useState<SiteListState>({ status: "idle" });
  const listing = scope.mode === "selected";

  useEffect(() => {
    if (!listing || disabled) return;
    let alive = true;
    setList({ status: "loading" });
    void window.moshi
      ?.invoke<BrowserCookieSourceSitesResult>(ch.webCookieListSourceSites, {
        browserFamily,
        browserProfile,
      })
      .then((res) => {
        if (!alive) return;
        if (!res) {
          setList({ status: "error", message: t.emptySites(browserLabel) });
          return;
        }
        if (res.ok) {
          setList({ status: "ready", sites: res.sites });
        } else {
          setList({ status: "error", message: formatCookieFailureMessage(res, language) });
        }
      })
      .catch((error: unknown) => {
        if (alive) {
          setList({
            status: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      });
    return () => {
      alive = false;
    };
  }, [listing, disabled, browserFamily, browserProfile, browserLabel, language, t]);

  const chosen = useMemo(
    () => new Set(scope.mode === "selected" ? scope.hosts : []),
    [scope],
  );
  const needle = query.trim().toLowerCase();

  const matchingGroups = useMemo(() => {
    if (list.status !== "ready") return [];
    if (!needle) return list.sites;
    return list.sites
      .map((group) => {
        if (group.site.includes(needle)) return group;
        const matchedHosts = group.hosts.filter((h) => h.host.includes(needle));
        if (matchedHosts.length === 0) return null;
        return {
          ...group,
          hosts: matchedHosts,
          cookies: matchedHosts.reduce((sum, item) => sum + item.cookies, 0),
        };
      })
      .filter((entry): entry is BrowserCookieSourceSiteGroup => entry !== null);
  }, [list, needle]);

  const visibleGroups = useMemo(() => {
    const head = matchingGroups.slice(0, MAX_LISTED_SITES);
    const tailSelected = matchingGroups
      .slice(MAX_LISTED_SITES)
      .filter((group) => group.hosts.some((h) => chosen.has(h.host)));
    return [...head, ...tailSelected];
  }, [matchingGroups, chosen]);

  const atCap = chosen.size >= MAX_COOKIE_IMPORT_HOSTS;

  const toggleHost = (host: string, checked: boolean): void => {
    const next = new Set(chosen);
    if (checked) {
      if (next.size >= MAX_COOKIE_IMPORT_HOSTS) return;
      next.add(host);
    } else {
      next.delete(host);
    }
    onScopeChange({ mode: "selected", hosts: [...next].sort() });
  };

  const toggleSiteGroup = (group: BrowserCookieSourceSiteGroup, checked: boolean): void => {
    const next = new Set(chosen);
    for (const item of group.hosts) {
      if (checked) {
        if (next.size >= MAX_COOKIE_IMPORT_HOSTS) break;
        next.add(item.host);
      } else {
        next.delete(item.host);
      }
    }
    onScopeChange({ mode: "selected", hosts: [...next].sort() });
  };

  return (
    <div className="browser-cookie-scope">
      <div className="browser-cookie-scope__header">
        <span className="browser-annotator-label">{t.scopeLabel}</span>
        <div className="right-surface-seg" role="group" aria-label={t.scopeLabel}>
          {currentHost ? (
            <button
              type="button"
              className={scope.mode === "host" ? "active" : ""}
              aria-pressed={scope.mode === "host"}
              disabled={disabled}
              title={currentHost}
              onClick={() =>
                onScopeChange({
                  mode: "host",
                  host: currentHost,
                  includeDomainCookies: scope.mode === "host" ? scope.includeDomainCookies : true,
                })
              }
            >
              {currentHost}
            </button>
          ) : null}
          <button
            type="button"
            className={scope.mode === "selected" ? "active" : ""}
            aria-pressed={scope.mode === "selected"}
            disabled={disabled}
            onClick={() => {
              if (scope.mode !== "selected") {
                onScopeChange({
                  mode: "selected",
                  hosts: currentHost ? [currentHost] : [],
                });
              }
            }}
          >
            {t.scopeChoose}
          </button>
          <button
            type="button"
            className={scope.mode === "all" ? "active" : ""}
            aria-pressed={scope.mode === "all"}
            disabled={disabled}
            onClick={() => onScopeChange({ mode: "all", confirmed: false })}
          >
            {t.scopeAll}
          </button>
        </div>
      </div>

      {scope.mode === "host" ? (
        <div className="browser-cookie-scope__box">
          <label className="browser-cookie-checkbox">
            <input
              type="checkbox"
              checked={scope.includeDomainCookies}
              disabled={disabled}
              onChange={(event) =>
                onScopeChange({
                  ...scope,
                  includeDomainCookies: event.target.checked,
                })
              }
            />
            <span>{t.includeDomainCookies}</span>
          </label>
          <p className="browser-cookie-hint">
            {scope.includeDomainCookies ? t.domainCookiesNotice : t.hostOnlyNotice}
          </p>
        </div>
      ) : null}

      {scope.mode === "all" ? (
        <div className="browser-cookie-scope__box browser-cookie-scope__box--warn">
          <p className="browser-cookie-hint">{t.allSitesWarning}</p>
          <label className="browser-cookie-checkbox">
            <input
              type="checkbox"
              checked={scope.confirmed}
              disabled={disabled}
              onChange={(event) =>
                onScopeChange({ mode: "all", confirmed: event.target.checked })
              }
            />
            <span>{t.allSitesConfirmCheck}</span>
          </label>
        </div>
      ) : null}

      {scope.mode === "selected" ? (
        <div className="browser-cookie-scope__picker">
          <input
            type="search"
            className="right-surface-url-input"
            value={query}
            disabled={disabled || list.status !== "ready"}
            placeholder={t.searchPlaceholder(browserLabel)}
            aria-label={t.searchPlaceholder(browserLabel)}
            onChange={(event) => setQuery(event.target.value)}
          />

          <div
            className="browser-cookie-site-list"
            role="group"
            aria-label={t.scopeLabel}
            aria-busy={list.status === "loading"}
          >
            {list.status === "loading" ? (
              <div className="browser-cookie-site-list__empty" role="status">
                {t.loadingSites}
              </div>
            ) : list.status === "error" ? (
              <div className="browser-cookie-site-list__empty browser-cookie-site-list__empty--error" role="alert">
                {list.message}
              </div>
            ) : visibleGroups.length === 0 ? (
              <div className="browser-cookie-site-list__empty">
                {list.status === "ready" && list.sites.length === 0
                  ? t.emptySites(browserLabel)
                  : t.noMatchingSites}
              </div>
            ) : (
              visibleGroups.map((group) => {
                const allGroupSelected =
                  group.hosts.length > 0 && group.hosts.every((h) => chosen.has(h.host));
                const someGroupSelected =
                  !allGroupSelected && group.hosts.some((h) => chosen.has(h.host));
                const singleHost = group.hosts.length === 1 ? group.hosts[0] : null;
                if (singleHost) {
                  const rowDisabled = disabled || (atCap && !chosen.has(singleHost.host));
                  return (
                    <label
                      key={singleHost.host}
                      className={`browser-cookie-site-row${rowDisabled ? " is-disabled" : ""}`}
                    >
                      <input
                        type="checkbox"
                        checked={chosen.has(singleHost.host)}
                        disabled={rowDisabled}
                        onChange={(event) => toggleHost(singleHost.host, event.target.checked)}
                      />
                      <span className="browser-cookie-site-row__name">{singleHost.host}</span>
                      <span className="browser-cookie-site-row__count">{singleHost.cookies}</span>
                    </label>
                  );
                }
                return (
                  <div key={group.site} className="browser-cookie-site-group">
                    <label className="browser-cookie-site-row browser-cookie-site-row--group">
                      <input
                        type="checkbox"
                        checked={allGroupSelected}
                        ref={(el) => {
                          if (el) el.indeterminate = someGroupSelected;
                        }}
                        disabled={disabled || (atCap && !allGroupSelected && !someGroupSelected)}
                        onChange={(event) => toggleSiteGroup(group, event.target.checked)}
                      />
                      <span className="browser-cookie-site-row__name">{group.site}</span>
                      <span className="browser-cookie-site-row__count">{group.cookies}</span>
                    </label>
                    <div className="browser-cookie-site-group__hosts">
                      {group.hosts.map((item) => {
                        const rowDisabled = disabled || (atCap && !chosen.has(item.host));
                        return (
                          <label
                            key={item.host}
                            className={`browser-cookie-site-row browser-cookie-site-row--sub${rowDisabled ? " is-disabled" : ""}`}
                          >
                            <input
                              type="checkbox"
                              checked={chosen.has(item.host)}
                              disabled={rowDisabled}
                              onChange={(event) => toggleHost(item.host, event.target.checked)}
                            />
                            <span className="browser-cookie-site-row__name">{item.host}</span>
                            <span className="browser-cookie-site-row__count">{item.cookies}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                );
              })
            )}
            {matchingGroups.length > visibleGroups.length ? (
              <div className="browser-cookie-site-list__more">
                {t.truncatedSites(visibleGroups.length, matchingGroups.length)}
              </div>
            ) : null}
          </div>

          <div className="browser-cookie-scope__footer">
            <span role="status">
              {atCap ? `${t.chosenCap(MAX_COOKIE_IMPORT_HOSTS)} ` : ""}
              {t.chosenCount(chosen.size)}
            </span>
            <p className="browser-cookie-hint">{t.ssoHint}</p>
          </div>
        </div>
      ) : null}
    </div>
  );
}
