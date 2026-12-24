import type { Language } from "../../../../shared/contracts";
import type {
  BrowserCookieImportFailure,
  BrowserCookieImportWarning,
  BrowserCookieRefreshSummary,
  ExternalCookieImportSummary,
} from "../../../../shared/browser-cookies/types";

export const browserCookieCopy = {
  "zh-CN": {
    modalTitle: "Profile 与 Cookie 管理",
    floatingModalTitle: "悬浮浏览器 Cookie 管理",
    tabExternal: "从本机浏览器导入",
    tabManual: "手动导入（JSON / Netscape）",
    profileLabel: "当前 Profile",
    newProfilePlaceholder: "新建 Profile（字母/数字/._-）",
    addProfile: "添加 Profile",
    deleteProfile: "删除 Profile",
    invalidProfile: "Profile 名称仅支持 1-48 位字母、数字、点、下划线或连字符。",
    sourceBadgePrefix: "最近导入：",
    sourceBadgeSites: (count: number) => `${count} 个站点`,
    sourceBadgeAllSites: "全部站点",
    refreshCookies: "刷新 Cookie",
    refreshing: "刷新中…",
    overrideChanged: "连同已变更站点一起覆盖",
    detectingBrowsers: "正在检测本机已安装的浏览器…",
    noBrowsersFound: "未检测到支持自动读取的本机浏览器（当前支持 macOS Chromium 家族与 Firefox）。你仍可使用「手动导入」标签页。",
    sourceBrowserLabel: "源浏览器",
    sourceProfileLabel: "源浏览器 Profile",
    experimentalBadge: "实验性",
    scopeLabel: "导入范围",
    scopeCurrentHost: "当前主机",
    scopeChoose: "选择站点…",
    scopeAll: "全部站点",
    includeDomainCookies: "同时包含父域 Cookie（如 .example.com，用于同域企业 SSO）",
    domainCookiesNotice: "包含父域 Cookie 时，同一注册域下的其他子域也可能共享该登录态；但不会导入其他子域单独保存的 Cookie。",
    hostOnlyNotice: "仅导入当前主机的独立 Cookie，不会带入父域或兄弟子域 Cookie。",
    allSitesWarning: "导入全部站点会将源浏览器中的其他网站登录态一并带入当前 Profile（自动排除 localhost 与 IP）。请确认后再执行。",
    allSitesConfirmCheck: "我确认要导入该 Profile 下的全部站点 Cookie",
    searchPlaceholder: (browser: string) => `搜索 ${browser} 中的站点或主机…`,
    loadingSites: "正在扫描站点列表（不触碰钥匙串）…",
    emptySites: (browser: string) => `${browser} 当前 Profile 中暂无可导入的站点 Cookie`,
    noMatchingSites: "没有匹配的站点",
    truncatedSites: (shown: number, total: number) => `当前显示前 ${shown} / 共 ${total} 个站点，请输入关键词搜索更多。`,
    chosenCount: (count: number) => `已选择 ${count} 个主机`,
    chosenCap: (max: number) => `单次最多选择 ${max} 个主机。`,
    ssoHint: "通过 Google / Okta / 企业 SSO 登录的站点，建议同时勾选对应的 SSO 站点。",
    keychainHint: "导入时 macOS 可能弹出钥匙串授权框，请点击「允许」（无需点「始终允许」）。",
    sessionPersistenceHint: "导入的会话状态会经系统安全存储加密保存在本机，可在设置中随时关闭。",
    importFromBrowser: (browser: string) => `从 ${browser} 导入`,
    importing: "导入中…",
    manualInputLabel: "粘贴 JSON Cookie 数组或 Netscape cookies.txt",
    manualInputPlaceholder: '[{"name":"session","value":"...","domain":"example.com","path":"/"}] 或 Netscape cookies.txt 文本',
    manualImportBtn: "导入 Cookies",
    clearCookies: "清空当前 Profile Cookies",
    clearing: "清空中…",
    close: "关闭",
    bannerTitle: (site: string, browser: string) => `已在 ${browser} 中登录 ${site}？`,
    bannerDetail: (host: string, browser: string, profile: string) =>
      `从 ${browser} (${profile}) 导入 ${host} 的 Cookie 即可直接使用该登录态，不会导入其他子域单独保存的 Cookie。`,
    bannerNever: "对此站点不再询问",
    bannerImport: (browser: string) => `从 ${browser} 导入`,
    bannerImporting: "导入中…",
    bannerRetry: "重试",
    bannerDismiss: "暂不",
    firstImportHintText: "需要复用 Chrome / Firefox 的已登录状态？可一键导入站点 Cookie，无需重复登录。",
    firstImportHintAction: "从本机浏览器导入",
    firstImportHintDismiss: "不再提示",
    cookiesButtonImportedTitle: (browser: string, profile: string) =>
      `Cookie 管理（最近导入：${browser} · ${profile}）`,
    settingsTitle: "内置浏览器 Cookie 与登录态",
    settingsSuggestLabel: "在登录页自动提示从本机浏览器导入登录态",
    settingsSuggestHint: "打开 HTTPS 登录页（如 GitLab / GitHub）时在工具栏下方显示一键导入提示，后台仅扫描域名与时间，绝不触发钥匙串。",
    settingsKeepSessionLabel: "跨重启保留 Session Cookie",
    settingsKeepSessionHint: "通过系统安全存储加密保存无过期时间的会话 Cookie，避免重启 ELO 后掉登录态。关闭后将立即删除已保存的会话快照。",
    settingsInsecureStorage: (reason?: string) =>
      `当前环境未检测到安全的系统加密后端${reason ? `（${reason}）` : ""}，已禁用会话快照持久化（不影响正常浏览）。`,
    settingsDeclinedCount: (count: number) => `已忽略的登录提示站点：${count} 个`,
    settingsClearDeclined: "重置「不再询问」列表",
    settingsClearedDeclined: (count: number) => `已重置 ${count} 个已忽略站点。`,
  },
  en: {
    modalTitle: "Profile & Cookie Manager",
    floatingModalTitle: "Floating Browser Cookie Manager",
    tabExternal: "Import from Browser",
    tabManual: "Manual Import (JSON / Netscape)",
    profileLabel: "Active Profile",
    newProfilePlaceholder: "New profile (letters/digits/._-)",
    addProfile: "Add Profile",
    deleteProfile: "Delete Profile",
    invalidProfile: "Profile ID must be 1–48 characters using letters, numbers, '.', '_', or '-'.",
    sourceBadgePrefix: "Last imported: ",
    sourceBadgeSites: (count: number) => `${count} ${count === 1 ? "site" : "sites"}`,
    sourceBadgeAllSites: "All sites",
    refreshCookies: "Refresh Cookies",
    refreshing: "Refreshing…",
    overrideChanged: "Also overwrite locally changed sites",
    detectingBrowsers: "Detecting installed browsers…",
    noBrowsersFound: "No supported local browsers detected (macOS Chromium family & Firefox). You can still use Manual Import.",
    sourceBrowserLabel: "Source Browser",
    sourceProfileLabel: "Source Profile",
    experimentalBadge: "Experimental",
    scopeLabel: "Import Scope",
    scopeCurrentHost: "Current host",
    scopeChoose: "Choose sites…",
    scopeAll: "All sites",
    includeDomainCookies: "Include parent-domain cookies (e.g. .example.com for same-domain SSO)",
    domainCookiesNotice: "Parent-domain cookies may also authenticate sibling subdomains on the same registrable domain. Host-only cookies of other subdomains are never imported.",
    hostOnlyNotice: "Only host-only cookies for the active host will be imported.",
    allSitesWarning: "All-sites import brings logins for other websites from this browser profile into the active profile (loopback & IP hosts are excluded). Confirm before proceeding.",
    allSitesConfirmCheck: "I confirm importing cookies for all sites from this profile",
    searchPlaceholder: (browser: string) => `Search sites or hosts in ${browser}…`,
    loadingSites: "Scanning site list (no keychain access)…",
    emptySites: (browser: string) => `No importable site cookies found in this ${browser} profile`,
    noMatchingSites: "No matching sites",
    truncatedSites: (shown: number, total: number) => `Showing ${shown} of ${total} sites. Search to find more.`,
    chosenCount: (count: number) => `${count} ${count === 1 ? "host" : "hosts"} selected`,
    chosenCap: (max: number) => `You can select up to ${max} hosts at once.`,
    ssoHint: "Sites that sign in via Google, Okta, or enterprise SSO may also need that SSO host selected.",
    keychainHint: 'macOS may prompt for Keychain access during import — click "Allow" (do not use "Always Allow").',
    sessionPersistenceHint: "Imported session logins are stored encrypted via OS secure storage and can be turned off in Settings.",
    importFromBrowser: (browser: string) => `Import from ${browser}`,
    importing: "Importing…",
    manualInputLabel: "Paste JSON cookie array or Netscape cookies.txt",
    manualInputPlaceholder: '[{"name":"session","value":"...","domain":"example.com","path":"/"}] or Netscape cookies.txt text',
    manualImportBtn: "Import Cookies",
    clearCookies: "Clear Profile Cookies",
    clearing: "Clearing…",
    close: "Close",
    bannerTitle: (site: string, browser: string) => `Signed in to ${site} in ${browser}?`,
    bannerDetail: (host: string, browser: string, profile: string) =>
      `Import ${host} cookies from ${browser} (${profile}) to use that login here. Host-only cookies of other subdomains stay untouched.`,
    bannerNever: "Don’t ask for this site",
    bannerImport: (browser: string) => `Import from ${browser}`,
    bannerImporting: "Importing…",
    bannerRetry: "Try again",
    bannerDismiss: "Not now",
    firstImportHintText: "Already signed in on Chrome or Firefox? Import site cookies here to reuse your logins.",
    firstImportHintAction: "Import from Browser",
    firstImportHintDismiss: "Hide hint",
    cookiesButtonImportedTitle: (browser: string, profile: string) =>
      `Cookie Manager (last imported: ${browser} · ${profile})`,
    settingsTitle: "Embedded Browser Cookies & Sessions",
    settingsSuggestLabel: "Suggest importing browser logins on sign-in pages",
    settingsSuggestHint: "Shows a one-click import banner on HTTPS sign-in pages (e.g. GitLab / GitHub). Background scanning reads only host names and timestamps and never touches Keychain.",
    settingsKeepSessionLabel: "Keep session cookies across restarts",
    settingsKeepSessionHint: "Encrypts session cookies (without expiry) via OS secure storage so logins survive app restarts. Turning off immediately removes saved snapshots.",
    settingsInsecureStorage: (reason?: string) =>
      `No secure OS encryption backend is available${reason ? ` (${reason})` : ""}. Session snapshots are disabled (normal browsing is unaffected).`,
    settingsDeclinedCount: (count: number) => `Ignored sign-in prompt sites: ${count}`,
    settingsClearDeclined: "Reset “Don’t ask” list",
    settingsClearedDeclined: (count: number) => `Reset ${count} ignored ${count === 1 ? "site" : "sites"}.`,
  },
} as const;

export function formatCookieFailureMessage(
  failure: Pick<BrowserCookieImportFailure, "reason" | "reasonCode" | "reasonParams" | "reasonDetail">,
  language: Language,
): string {
  if (language === "en") return failure.reason;
  const browser = String(failure.reasonParams?.browser ?? "源浏览器");
  const profile = String(failure.reasonParams?.profile ?? "");
  switch (failure.reasonCode) {
    case "notAuthorized":
      return "未授权的 Cookie 操作请求。";
    case "invalidScope":
      return "必须明确选择导入范围后才能执行导入。";
    case "invalidConfirmation":
      return "全站点导入确认已过期或无效，请重新勾选确认。";
    case "profileNotFound":
      return "未找到对应的浏览器 Profile。";
    case "invalidBrowserProfile":
      return "无效的源浏览器 Profile 名称。";
    case "browserNotFound":
      return "本机未找到该浏览器。";
    case "browserProfileDatabaseMissing":
      return `在 Profile「${profile}」中未找到 Cookie 数据库。`;
    case "unsupportedPlatformSource":
      return `当前操作系统暂不支持从 ${browser} 自动导入。`;
    case "ineligibleTarget":
      return "本地地址、IP、预览页或 SSH 隧道页不支持外部 Cookie 导入。";
    case "offerExpired":
      return "当前登录提示已过期或页面已跳转，请重新操作。";
    case "databaseNotFound":
      return `未找到 ${browser} 的 Cookie 数据库。`;
    case "databaseCopyFailed":
      return `无法复制 ${browser} 的 Cookie 数据库，请尝试先关闭 ${browser} 后重试。`;
    case "noCookies":
      return `${browser} 中暂无 Cookie。`;
    case "noCookiesForScope":
      return "在源浏览器该 Profile 中未找到所选主机的 Cookie，请确认是否选对了 Profile。";
    case "noRefreshSource":
      return "当前 Profile 还没有可刷新的外部浏览器导入记录。";
    case "noValidCookies":
      return `${browser} 中未找到可导入的有效 Cookie。`;
    case "allCookiesExpired":
      return `${browser} 中的对应 Cookie 均已过期。`;
    case "encryptionKeyDenied":
      return `无法访问 ${browser} 加密密钥（系统钥匙串可能拒绝了授权），请重试并在弹窗中点击「允许」。`;
    case "readFailed":
      return `无法读取 ${browser} 的 Cookie 数据。`;
    case "importFailed":
      return `从 ${browser} 导入 Cookie 失败。`;
    case "importFailedTryClosing":
      return `从 ${browser} 导入 Cookie 失败，请尝试关闭 ${browser} 后重试。`;
    case "importFailedWithDetail":
      return `从 ${browser} 导入 Cookie 失败：${failure.reasonDetail ?? failure.reason}`;
    case "macFullDiskAccess":
      return `macOS 拒绝访问 ${browser} 数据，请前往「系统设置 → 隐私与安全性 → 完全磁盘访问权限」授权后重启应用。`;
    case "clearFailed":
      return "无法完全清除 Cookie 或会话快照，请重试。";
    case "importInProgress":
      return "当前 Profile 已有正在进行的 Cookie 操作，请稍候。";
    default:
      return failure.reason;
  }
}

export function formatImportWarning(warning: BrowserCookieImportWarning, language: Language): string {
  if (language === "zh-CN") {
    if (warning.reason === "app-bound-encryption") {
      return `有 ${warning.failedCookies} 条 Cookie 受系统 App-Bound Encryption 保护无法解密，已保留目标原有登录态。`;
    }
    if (warning.reason === "linux-keyring-unavailable") {
      return `有 ${warning.failedCookies} 条 Cookie 因系统密钥环未解锁无法解密。`;
    }
    return `有 ${warning.failedCookies} 条 Cookie 无法解密并已跳过。`;
  }
  if (warning.reason === "app-bound-encryption") {
    return `${warning.failedCookies} cookies use OS App-Bound Encryption and could not be decrypted; existing logins were preserved.`;
  }
  if (warning.reason === "linux-keyring-unavailable") {
    return `${warning.failedCookies} cookies could not be decrypted because the OS keyring is locked.`;
  }
  return `${warning.failedCookies} cookies could not be decrypted and were skipped.`;
}

export function formatImportSummaryText(
  summary: ExternalCookieImportSummary,
  browserLabel: string,
  language: Language,
): string {
  const parts: string[] = [];
  if (language === "zh-CN") {
    parts.push(`已从 ${browserLabel} 导入 ${summary.importedCookies} 条 Cookie（覆盖 ${summary.domains.length} 个域）`);
    if (summary.writeRejectedCookies > 0) parts.push(`拒绝 ${summary.writeRejectedCookies} 条`);
    if (summary.unknownOutcomeCookies > 0) parts.push(`结果未知 ${summary.unknownOutcomeCookies} 条`);
    if ((summary.partitionSkippedCookies ?? 0) > 0) parts.push(`跳过分区 Cookie ${summary.partitionSkippedCookies} 条`);
    if (summary.warning) parts.push(formatImportWarning(summary.warning, language));
    return parts.join("；");
  }
  parts.push(`Imported ${summary.importedCookies} cookies from ${browserLabel} (${summary.domains.length} domains)`);
  if (summary.writeRejectedCookies > 0) parts.push(`${summary.writeRejectedCookies} rejected`);
  if (summary.unknownOutcomeCookies > 0) parts.push(`${summary.unknownOutcomeCookies} unknown`);
  if ((summary.partitionSkippedCookies ?? 0) > 0) parts.push(`${summary.partitionSkippedCookies} partitioned skipped`);
  if (summary.warning) parts.push(formatImportWarning(summary.warning, language));
  return parts.join("; ");
}

export function formatRefreshSummaryText(
  refresh: BrowserCookieRefreshSummary,
  browserLabel: string,
  language: Language,
): string {
  const updated = refresh.refreshedSites.length;
  const upToDate = refresh.upToDateSites.length + refresh.renewedSites.length;
  const kept = refresh.keptChangedSites.length;
  const empty = refresh.sourceEmptySites.length;
  const failed = refresh.failedSites.length;

  if (language === "zh-CN") {
    const parts: string[] = [`已从 ${browserLabel} 完成刷新`];
    if (updated > 0) parts.push(`已更新 ${updated} 个站点`);
    if (upToDate > 0) parts.push(`已是最新 ${upToDate} 个`);
    if (kept > 0) parts.push(`保留本地已变更 ${kept} 个`);
    if (empty > 0) parts.push(`源浏览器已无登录态 ${empty} 个`);
    if (failed > 0) parts.push(`失败 ${failed} 个`);
    return parts.join(" · ");
  }
  const parts: string[] = [`Refreshed from ${browserLabel}`];
  if (updated > 0) parts.push(`${updated} updated`);
  if (upToDate > 0) parts.push(`${upToDate} up to date`);
  if (kept > 0) parts.push(`${kept} locally changed kept`);
  if (empty > 0) parts.push(`${empty} signed out in source`);
  if (failed > 0) parts.push(`${failed} failed`);
  return parts.join(" · ");
}
