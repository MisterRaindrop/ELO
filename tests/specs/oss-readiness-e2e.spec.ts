import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Locator } from "playwright";
import { describe, expect, it } from "vitest";
import { AI_PROXY_SESSION_PARTITION } from "../../src/main/network/electron-http-client";
import { resolveCursorAuthPaths } from "../../src/main/rate-limits/cursor-provider";
import { ipcChannels, type AppSnapshot, type Language } from "../../src/shared/contracts";
import { providerAccountChannels } from "../../src/shared/provider-accounts";
import { rateLimitChannels, type RateLimitsSnapshot } from "../../src/shared/rate-limits";
import { ElectronPlaywrightDriver } from "../harness/drivers/electron-playwright";
import { assertHealthy, hostMoshiStamp, invokeMoshi, readProfileJson } from "../harness/oracle";

const boardButton = 'button.workspace__titlebar-button[aria-label="Workspace board"], button.workspace__titlebar-button[aria-label="工作区板"]';
const titlebar = ".workspace:not([hidden]) > .workspace__titlebar";
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const noQuota = { providers: [], refreshing: false };

async function writeFixture(root: string, relativePath: string, contents: object): Promise<void> {
  const path = join(root, relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(contents)}\n`, { mode: 0o600 });
}

// Each profile has its own Electron process. Block and count attempts there so a
// failed Keychain lookup or a failed real request cannot masquerade as isolation.
async function guardQuotaAccess(driver: ElectronPlaywrightDriver) {
  return driver.getApplication().evaluateHandle(({ net, session }, partition) => {
    const attempts = { keychain: 0, network: 0 };
    // The providers already captured promisified execFile when the app loaded.
    const prototype = process.getBuiltinModule("node:child_process").ChildProcess.prototype as unknown as {
      spawn(options: { file: string }): number;
    };
    const spawn = prototype.spawn;
    prototype.spawn = function (options) {
      if (options.file === "security" || options.file.endsWith("/security")) {
        attempts.keychain++;
        throw new Error("Unexpected Keychain access");
      }
      return spawn.call(this, options);
    };
    const blockNetwork = async () => {
      attempts.network++;
      throw new Error("Unexpected network access");
    };
    session.fromPartition(partition).fetch = blockNetwork;
    net.fetch = blockNetwork;
    globalThis.fetch = blockNetwork;
    return attempts;
  }, AI_PROXY_SESSION_PARTITION);
}

async function withProfile(
  language: Language,
  run: (driver: ElectronPlaywrightDriver) => Promise<void>,
  prepare?: (root: string) => Promise<void>,
): Promise<void> {
  const stamp = await hostMoshiStamp();
  const driver = new ElectronPlaywrightDriver({
    readySelector: boardButton,
    artifactsDirectory: join(tmpdir(), "elo-oss-readiness"),
    async prepareProfile(root) {
      await writeFixture(root, "userData/language.json", { language });
      await prepare?.(root);
    },
  });
  let failed = true;
  try {
    await driver.launch();
    const pid = driver.getApplication().process().pid;
    await expect.poll(() => driver.getRuntimeEvents().some(
      (event) => event.pid === pid && event.event === "snapshot-ready",
    ), { timeout: 15_000 }).toBe(true);
    await run(driver);
    assertHealthy(driver);
    failed = false;
  } finally {
    try {
      await driver.stop({ failure: failed });
    } finally {
      expect(await hostMoshiStamp(), "The host's real ~/.moshi directory changed").toEqual(stamp);
    }
  }
}

async function expectFocused(locator: Locator): Promise<void> {
  await expect.poll(() => locator.evaluate((element) => element.ownerDocument.activeElement === element)).toBe(true);
}

async function expectEnglishShell(driver: ElectronPlaywrightDriver): Promise<void> {
  const page = driver.getPage();
  await expect.poll(async () => (await invokeMoshi<AppSnapshot>(page, ipcChannels.snapshotGet)).language).toBe("en");
  await page.locator(titlebar).getByRole("button", { name: "New session", exact: true }).waitFor();
  await page.getByRole("navigation", { name: "Primary navigation", exact: true }).waitFor();
  for (const selector of [titlebar, "#hub-sidebar", ".status-bar"]) {
    const chrome = page.locator(selector);
    await chrome.waitFor({ state: "visible" });
    expect(await chrome.ariaSnapshot(), selector).not.toMatch(cjk);
    expect(await chrome.innerText(), selector).not.toMatch(cjk);
    const tooltips = await chrome.locator("[title]").filter({ visible: true }).evaluateAll(
      (elements) => elements.map((element) => element.getAttribute("title")).join("\n"),
    );
    expect(tooltips, selector).not.toMatch(cjk);
  }
}

// Build the app first, then run:
// MOSHI_OSS_E2E=1 npx vitest run tests/specs/oss-readiness-e2e.spec.ts
describe.skipIf(process.env.MOSHI_OSS_E2E !== "1")("ELO open-source readiness in Electron", () => {
  it("keeps the chosen English language and English shell across reload and restart", async () => {
    await withProfile("zh-CN", async (driver) => {
      const page = driver.getPage();
      expect((await invokeMoshi<AppSnapshot>(page, ipcChannels.snapshotGet)).language).toBe("zh-CN");
      await page.getByRole("navigation", { name: "主导航", exact: true }).getByRole("button", { name: "设置", exact: true }).click();
      const settings = page.getByRole("dialog", { name: "设置", exact: true });
      await settings.getByRole("button", { name: "外观", exact: true }).click();
      await settings.getByRole("combobox", { name: "界面语言", exact: true }).selectOption("en");
      await expect.poll(() => readProfileJson(driver, "language.json")).toEqual({ language: "en" });
      await page.getByRole("dialog", { name: "Settings", exact: true }).getByRole("button", { name: /^Back to app\b/u }).click();
      await expectEnglishShell(driver);

      await page.reload({ waitUntil: "domcontentloaded" });
      await expectEnglishShell(driver);

      const profile = driver.getIsolationRoot();
      const pid = driver.getApplication().process().pid;
      await driver.executeAction({ type: "restart" });
      expect(driver.getIsolationRoot()).toBe(profile);
      expect(driver.getApplication().process().pid).not.toBe(pid);
      await expectEnglishShell(driver);
      expect(await readProfileJson(driver, "language.json")).toEqual({ language: "en" });
    });
  }, 90_000);

  it("supports keyboard palette navigation, focus return, and Escape from a modal", async () => {
    await withProfile("en", async (driver) => {
      const page = driver.getPage();
      const anchor = page.locator(titlebar).getByRole("button", { name: "New session", exact: true });
      const palette = page.getByRole("dialog", { name: "Commands", exact: true });
      const lookup = palette.getByRole("combobox");
      await anchor.focus();
      await driver.executeAction({ type: "press", key: "Meta+k" });
      await expectFocused(lookup);
      await driver.executeAction({ type: "press", key: "Tab" });
      await expectFocused(lookup);

      const selected = palette.locator('[role="option"][aria-selected="true"]');
      const initial = await selected.getAttribute("id");
      expect(initial).toBeTruthy();
      await driver.executeAction({ type: "press", key: "ArrowDown" });
      await expect.poll(() => lookup.getAttribute("aria-activedescendant")).not.toBe(initial);
      expect(await lookup.getAttribute("aria-activedescendant")).toBe(await selected.getAttribute("id"));
      await driver.executeAction({ type: "press", key: "Escape" });
      await palette.waitFor({ state: "hidden" });
      await expectFocused(anchor);

      await driver.executeAction({ type: "press", key: "Meta+k" });
      await expectFocused(lookup);
      await lookup.pressSequentially("Clean up worktrees");
      await palette.getByRole("option", { name: "Clean up worktrees…", exact: true, selected: true }).waitFor();
      await driver.executeAction({ type: "press", key: "Enter" });
      await palette.waitFor({ state: "hidden" });
      const modal = page.getByRole("dialog", { name: "Worktree cleanup", exact: true });
      await expectFocused(modal);
      await driver.executeAction({ type: "press", key: "Escape" });
      await modal.waitFor({ state: "hidden" });
    });
  }, 90_000);

  it("keeps quota idle on cold start and isolates manual refreshes from Keychain and the network", async () => {
    await withProfile("en", async (driver) => {
      const page = driver.getPage();
      const attempts = await guardQuotaAccess(driver);
      expect(await invokeMoshi<RateLimitsSnapshot>(page, rateLimitChannels.get)).toEqual(noQuota);

      // All third-party quota polling is opt-in (off by default): refreshes stay idle until opted in.
      const offlineErrors = {
        claude: { prefKey: "claudeUsagePolling", error: "网络请求失败" },
        cursor: { prefKey: "cursorUsagePolling", error: "Cursor 额度请求失败" },
        opencode: { prefKey: "opencodeUsagePolling", error: "OpenCode Go 额度请求失败" },
      } as const;
      for (const provider of Object.keys(offlineErrors)) {
        const quota = await invokeMoshi<RateLimitsSnapshot>(page, rateLimitChannels.refresh, { provider, force: true });
        expect(await attempts.jsonValue(), `${provider} (default opt-out)`).toEqual({ keychain: 0, network: 0 });
        expect(quota).toEqual(noQuota);
      }

      // Local Codex rollout polling works cleanly without third-party opt-in.
      const codex = await invokeMoshi<RateLimitsSnapshot>(page, rateLimitChannels.refresh, { provider: "codex", force: true });
      expect(await attempts.jsonValue()).toEqual({ keychain: 0, network: 0 });
      expect(codex.refreshing).toBe(false);
      const rollout = codex.providers.find((entry) => entry.provider === "codex");
      expect(rollout).toMatchObject({ status: "ok", windows: [{ id: "5h", usedPercent: 48 }] });
      expect(rollout).not.toHaveProperty("plan");
      expect(JSON.stringify(codex)).not.toContain("fixture-only");

      // After opting in, each fixture-backed provider hits the offline adapter without touching Keychain or network.
      const offline = [];
      for (const [provider, { prefKey, error }] of Object.entries(offlineErrors)) {
        await invokeMoshi(page, providerAccountChannels.updateSettings, { [prefKey]: true });
        const quota = await invokeMoshi<RateLimitsSnapshot>(page, rateLimitChannels.refresh, { provider, force: true });
        offline.push({ provider, status: "error", windows: [], updatedAt: expect.any(String), error });
        expect(await attempts.jsonValue(), provider).toEqual({ keychain: 0, network: 0 });
        expect(quota.refreshing).toBe(false);
        expect(quota.providers.filter((entry) => entry.provider !== "codex"), provider).toEqual(offline);
      }
    }, async (root) => {
      await writeFixture(root, "home/.claude/.credentials.json", { claudeAiOauth: { accessToken: "fixture-only" } });
      const [dbPath] = resolveCursorAuthPaths({ HOME: join(root, "home") }).desktopDbPaths;
      await mkdir(dirname(dbPath), { recursive: true });
      const db = new DatabaseSync(dbPath);
      try {
        const payload = Buffer.from(JSON.stringify({ sub: "fixture-only" })).toString("base64url");
        db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
        db.prepare("INSERT INTO ItemTable VALUES ('cursorAuth/accessToken', ?)").run(`fixture-only.${payload}.signature`);
      } finally {
        db.close();
      }
      await writeFixture(root, "home/.local/share/opencode/auth.json", { "opencode-go": { type: "api", key: "fixture-only" } });
      await writeFixture(root, "home/.codex/auth.json", { plan_type: "team", tokens: { access_token: "fixture-only" } });
      await writeFixture(root, "home/.codex/sessions/rollout-oss-readiness.jsonl", {
        rate_limits: { primary: { used_percent: 48 } },
      });
    });
  }, 90_000);
});
