import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { NEW_SESSION_EFFORTS } from "../../shared/contracts";
import { fixedEffortForModel } from "../../shared/agent-launch-selection";
import { brainProviderLabels, brainProviders, type BrainModelOption, type BrainProvider, type ReasoningEffort } from "../../shared/bot-contracts";
import type { AccountProviderId, ProviderAccountLaunchEnv, ProviderAccountsSnapshot } from "../../shared/provider-accounts";
import type { PluginModelCatalog, PluginModelCatalogRequest } from "../../shared/plugins/plugin-model-catalog";
import {
  DEEPSEEK_DEFAULT_PLUGIN_MODEL, defaultPluginModelSettings, normalizePluginModelBaseUrl,
  pluginModelBaseUrlProblem, pluginModelProviderInfo, readPluginModelSettings,
  type PluginModelProvider, type PluginModelSettings,
} from "../../shared/plugins/plugin-model-settings";
import { loginEnvironment, withLoopbackNoProxy } from "../login-environment";
import { claudeModelOptionsFromCatalog, topLevelModel } from "./BotBrain";

export interface BrainModelCatalogDeps {
  loginEnv?: () => Promise<NodeJS.ProcessEnv>;
  providerAccounts?: {
    getSnapshot(options: { probeSystemCredentials: false }): Promise<ProviderAccountsSnapshot>;
    // System accounts do not need environment overrides.
    resolveLaunchEnv(provider: AccountProviderId): Promise<ProviderAccountLaunchEnv | undefined>;
  };
  pluginModelSettings?: () => PluginModelSettings;
  hasSecret?: (secretId: string) => Promise<boolean>;
  pluginModelCatalog?: { get(req: PluginModelCatalogRequest): Promise<PluginModelCatalog> };
  findCli?: (name: string, env: NodeJS.ProcessEnv) => Promise<string | undefined>;
  readCodexModels?: (env: NodeJS.ProcessEnv) => Promise<BrainModelOption[]>;
  readClaudeModels?: (env: NodeJS.ProcessEnv) => Promise<BrainModelOption[]>;
  readAntigravityModels?: (env: NodeJS.ProcessEnv) => Promise<BrainModelOption[]>;
  antigravityTimeoutMs?: number;
}

const allEfforts: readonly ReasoningEffort[] = NEW_SESSION_EFFORTS;
const standardEfforts: ReasoningEffort[] = ["low", "medium", "high"];
const ANTIGRAVITY_MODELS_TIMEOUT_MS = 25_000;
const antigravityCache = new Map<string, { expiresAt: number; models: Promise<BrainModelOption[]> }>();
const antigravityLastGood = new Map<string, BrainModelOption[]>();

function antigravityFamilies(rows: BrainModelOption[]): BrainModelOption[] {
  const ids = new Set<string>();
  const repeated = new Set<string>();
  const groups = new Map<string, { row: BrainModelOption; label: string; tier: string }[]>();
  for (const row of rows) {
    if (ids.has(row.id)) repeated.add(row.id);
    ids.add(row.id);
    const suffix = /^(.+)-(low|medium|high|xhigh|max)$/u.exec(row.id);
    const label = /^(.+?)\s*\((Low|Medium|High|XHigh|Extra|Max)\)$/u.exec(row.label);
    if (!suffix || !label) continue;
    const [, stem, tier] = suffix;
    const level = label[2] === "Extra" ? "xhigh" : label[2].toLowerCase();
    if (tier !== level) continue;
    const siblings = groups.get(stem) ?? [];
    siblings.push({ row, label: label[1].trim(), tier });
    groups.set(stem, siblings);
  }
  const merged = new Map<BrainModelOption, BrainModelOption>();
  for (const [id, siblings] of groups) {
    if (ids.has(id) || siblings.length < 2) continue;
    const label = siblings[0].label;
    if (siblings.some((item) => repeated.has(item.row.id) || item.label !== label)) continue;
    const tiers = new Map(siblings.map((item) => [item.tier, item.row.id]));
    const supportedEfforts = NEW_SESSION_EFFORTS.filter((tier) => tiers.has(tier));
    if (supportedEfforts.length !== siblings.length) continue;
    const variants = Object.fromEntries(supportedEfforts.map((tier) => [tier, tiers.get(tier)]));
    const family = { ...siblings[0].row, id, label, supportedEfforts, variants };
    for (const { row } of siblings) merged.set(row, family);
  }
  return [...new Set(rows.map((row) => merged.get(row) ?? row))];
}

async function readAntigravityModels(
  env: NodeJS.ProcessEnv,
  executable: string,
  timeoutMs = ANTIGRAVITY_MODELS_TIMEOUT_MS,
): Promise<BrainModelOption[]> {
  const cached = antigravityCache.get(executable);
  if (cached && cached.expiresAt > Date.now()) return cached.models;
  const models = new Promise<BrainModelOption[]>((resolve, reject) => {
    execFile(executable, ["models"], { env: withLoopbackNoProxy(env), encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 2_000_000 }, (error, stdout) => {
      if (error) { reject(error); return; }
      resolve(antigravityFamilies(stdout.split(/\r?\n/u).flatMap((line): BrainModelOption[] => {
        const fields = line.split("\t");
        const id = fields[0]?.trim();
        const label = fields[1]?.trim();
        // Progress messages (including "Fetching available models...") are not TSV rows.
        if (fields.length !== 2 || !id || /\s/u.test(id) || !label) return [];
        return [{ provider: "antigravity", id, label, catalogSource: "cli", supportedEfforts: [] }];
      })));
    }).stdin?.end();
  });
  const entry = { expiresAt: Date.now() + 5 * 60_000, models };
  antigravityCache.set(executable, entry);
  try {
    const rows = await models;
    if (rows.length) {
      antigravityLastGood.set(executable, rows);
      return rows;
    }
    if (antigravityCache.get(executable) === entry) antigravityCache.delete(executable);
    return antigravityLastGood.get(executable) ?? rows;
  } catch (error) {
    if (antigravityCache.get(executable) === entry) antigravityCache.delete(executable);
    const fallback = antigravityLastGood.get(executable);
    if (fallback?.length) return fallback;
    throw error;
  }
}

function home(env: NodeJS.ProcessEnv): string { return env.HOME?.trim() || homedir(); }
function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function text(value: unknown): string { return typeof value === "string" ? value.trim() : ""; }

async function readText(file: string): Promise<string> {
  return readFile(file, "utf8").catch(() => "");
}

/** CLI settings allow comments and trailing commas; preserve quoted URLs and model names. */
function parseConfig(raw: string): Record<string, unknown> | undefined {
  try {
    const uncommented = raw.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu,
      (token) => token.startsWith('"') ? token : " ");
    return object(JSON.parse(uncommented.replace(/("(?:\\.|[^"\\])*")|,\s*(?=[}\]])/gu, (_match, quoted: string | undefined) => quoted ?? "")));
  } catch { return undefined; }
}

async function findCli(name: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const directories = new Set([
    ...(env.PATH ?? "").split(delimiter).filter(Boolean),
    "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin",
    join(home(env), ".local", "bin"), join(home(env), ".opencode", "bin"), join(home(env), ".npm-global", "bin"),
  ]);
  for (const directory of directories) {
    const file = join(directory, name);
    try {
      await access(file, constants.X_OK);
      if ((await stat(file)).isFile()) return file;
    } catch { /* Try the next installation directory. */ }
  }
  return undefined;
}

function defaultOption(provider: BrainProvider, label: string, labelEn: string, supportedEfforts: ReasoningEffort[] = []): BrainModelOption {
  return { provider, id: "", label, labelEn, isDefault: true, supportedEfforts, catalogSource: "fallback" };
}

function codexFallback(): BrainModelOption[] {
  return [defaultOption("codex", "Codex（默认）", "Codex (default)", ["low", "medium"])];
}

async function readCodexModels(env: NodeJS.ProcessEnv): Promise<BrainModelOption[]> {
  const directory = env.CODEX_HOME?.trim() || join(home(env), ".codex");
  const [config, rawCache] = await Promise.all([readText(join(directory, "config.toml")), readText(join(directory, "models_cache.json"))]);
  const current = topLevelModel(config)?.trim();
  const cache = parseConfig(rawCache);
  const result: BrainModelOption[] = [];
  for (const row of Array.isArray(cache?.models) ? cache.models : []) {
    const model = object(row);
    const id = text(model?.slug);
    if (!id) continue;
    const levels = Array.isArray(model?.supported_reasoning_levels) ? model.supported_reasoning_levels : [];
    const efforts = levels.map((level) => typeof level === "string" ? level : object(level)?.effort)
      .filter((level): level is ReasoningEffort => allEfforts.includes(level as ReasoningEffort));
    const label = text(model?.display_name) || text(model?.displayName) || id;
    result.push({ provider: "codex", id, label: label.replace(/-([A-Za-z][A-Za-z0-9.]*)$/u, " $1"),
      catalogSource: "cli", ...(id === current ? { isDefault: true } : {}), supportedEfforts: efforts.length ? efforts : ["low", "medium"] });
  }
  result.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)) || a.label.localeCompare(b.label));
  if (!result.some((option) => option.isDefault)) {
    result.unshift(current
      ? { provider: "codex", id: current, label: current, isDefault: true, supportedEfforts: ["low", "medium"], catalogSource: "cli" }
      : codexFallback()[0]!);
  }
  return result;
}

function claudeFallback(): BrainModelOption[] {
  return [
    defaultOption("claude", "Claude（默认）", "Claude (default)", [...standardEfforts]),
    ...["opus", "sonnet", "haiku"].map((id): BrainModelOption => ({
      provider: "claude", id, label: `Claude ${id[0]!.toUpperCase()}${id.slice(1)}（最新）`,
      labelEn: `Claude ${id[0]!.toUpperCase()}${id.slice(1)} (latest)`, catalogSource: "fallback",
      supportedEfforts: id === "opus" ? ["low", "medium", "high", "max"] : [...standardEfforts],
    })),
  ];
}

async function readClaudeModels(env: NodeJS.ProcessEnv): Promise<BrainModelOption[]> {
  const directory = join(env.CLAUDE_CONFIG_DIR?.trim() || join(home(env), ".claude"), "cache", "model-catalog");
  const files = await readdir(directory).catch(() => []);
  const catalogs = (await Promise.all(files.filter((file) => file.endsWith(".json")).map(async (file) => parseConfig(await readText(join(directory, file))))))
    .filter((catalog) => catalog !== undefined)
    .sort((a, b) => (Number(b.fetchedAt) || 0) - (Number(a.fetchedAt) || 0));
  for (const catalog of catalogs) {
    try {
      const models = claudeModelOptionsFromCatalog(catalog);
      if (models.length) return models;
    } catch { /* An invalid or partial cache must not hide an older usable catalog. */ }
  }
  return claudeFallback();
}

async function geminiModels(env: NodeJS.ProcessEnv): Promise<BrainModelOption[]> {
  const base = env.GEMINI_CLI_HOME?.trim() || home(env);
  let configured = text(env.GEMINI_MODEL);
  for (const file of [join(base, ".gemini", "settings.json"), join(base, "settings.json")]) {
    const config = parseConfig(await readText(file));
    configured ||= text(object(config?.model)?.name) || text(config?.model);
  }
  const ids = configured ? [configured] : ["gemini-2.5-pro", "gemini-2.5-flash"];
  return [defaultOption("gemini", "Gemini（默认）", "Gemini (default)"), ...ids.map((id): BrainModelOption => ({
    provider: "gemini", id, label: id, supportedEfforts: [], catalogSource: configured ? "cli" : "fallback",
  }))];
}

async function openCodeModels(env: NodeJS.ProcessEnv): Promise<BrainModelOption[]> {
  const directory = join(env.XDG_CONFIG_HOME?.trim() || join(home(env), ".config"), "opencode");
  let configured = "";
  // Explicit file/content overrides have priority over the global configuration.
  for (const file of [join(directory, "opencode.jsonc"), join(directory, "opencode.json"), env.OPENCODE_CONFIG?.trim()]) {
    if (!file) continue;
    configured = text(parseConfig(await readText(file))?.model) || configured;
  }
  configured = text(parseConfig(env.OPENCODE_CONFIG_CONTENT ?? "")?.model) || configured;
  return [defaultOption("opencode", "OpenCode（默认）", "OpenCode (default)"), ...(configured ? [{
    provider: "opencode" as const, id: configured, label: configured, supportedEfforts: [], catalogSource: "cli" as const,
  }] : [])];
}

/** Read-only aggregation: API catalogs stay cache-only; AGY discovery is cached for five minutes. */
export async function buildBrainModelCatalog(deps: BrainModelCatalogDeps): Promise<BrainModelOption[]> {
  const [envResult, accountsResult, settingsResult] = await Promise.allSettled([
    Promise.resolve().then(() => (deps.loginEnv ?? loginEnvironment)()),
    Promise.resolve().then(() => deps.providerAccounts?.getSnapshot({ probeSystemCredentials: false })),
    Promise.resolve().then(() => deps.pluginModelSettings?.()),
  ]);
  const baseEnv = envResult.status === "fulfilled" ? envResult.value : { ...process.env };
  const snapshot = accountsResult.status === "fulfilled" ? accountsResult.value : undefined;
  const settings = readPluginModelSettings(settingsResult.status === "fulfilled" ? settingsResult.value : defaultPluginModelSettings);

  async function apiModels(provider: PluginModelProvider): Promise<BrainModelOption[]> {
    const configured = settings.models[provider];
    const endpoint = normalizePluginModelBaseUrl(settings.customBaseUrl);
    if (provider === "custom" && (!endpoint || pluginModelBaseUrlProblem(endpoint))) return [];
    const hasKey = await deps.hasSecret?.(pluginModelProviderInfo[provider].secretId) ?? false;
    if (!hasKey && !configured) return [];
    const fallback = provider === "deepseek" ? DEEPSEEK_DEFAULT_PLUGIN_MODEL : provider === "openai" ? "gpt-4o-mini" : "";
    let discovered: PluginModelCatalog["models"] = [];
    if (hasKey) {
      try {
        discovered = (await deps.pluginModelCatalog?.get({ provider, refresh: false, ...(provider === "custom" ? { customBaseUrl: endpoint } : {}) }))?.models ?? [];
      } catch { /* Keep configured/default models selectable when discovery is unavailable. */ }
    }
    const current = configured || fallback;
    const models = [...discovered, ...[configured, provider === "deepseek" ? fallback : current].filter(Boolean).map((id) => ({ id, label: id }))];
    return models.filter((model) => text(model.id)).map((model) => ({
      provider, id: model.id.trim(), label: model.label || model.id, catalogSource: "api", supportedEfforts: [],
      ...(model.id.trim() === current ? { isDefault: true } : {}),
      ...(!hasKey ? { unavailableReason: `尚未配置 ${pluginModelProviderInfo[provider].keyLabel}` } : {}),
    }));
  }

  const groups = await Promise.all(brainProviders.map(async (provider): Promise<BrainModelOption[]> => {
    try {
      let options: BrainModelOption[];
      let accountId: string | undefined;
      let accountLabel: string | undefined;
      if (provider === "deepseek" || provider === "openai" || provider === "custom") {
        options = await apiModels(provider);
      } else if (provider === "antigravity") {
        const env = { ...baseEnv };
        const executable = await (deps.findCli ?? findCli)("agy", env);
        if (!executable) return [];
        const discovered = await (deps.readAntigravityModels
          ? deps.readAntigravityModels(env)
          : readAntigravityModels(env, executable, deps.antigravityTimeoutMs)).catch(() => []);
        options = [
          defaultOption(provider, "Antigravity（默认）", "Antigravity (default)"),
          ...discovered.filter((option) => option.id.trim()).map((option) => ({
            ...option,
            isDefault: false,
            supportedEfforts: fixedEffortForModel(provider, option.id) ? [] : option.supportedEfforts,
          })),
        ].map((option) => ({ ...option, catalogSource: "cli" }));
      } else {
        const env = { ...baseEnv };
        const launch = await deps.providerAccounts?.resolveLaunchEnv(provider);
        for (const key of launch?.unset ?? []) delete env[key];
        Object.assign(env, launch?.env);
        const state = snapshot?.providers[provider];
        accountId = state?.activeAccountId;
        accountLabel = accountId === "system" ? "系统默认" : state?.accounts.find((account) => account.id === accountId)?.label;
        if (provider === "codex") {
          options = await (deps.readCodexModels ?? readCodexModels)(env).catch(codexFallback);
          if (!options.length) options = codexFallback();
        } else {
          const executable = await (deps.findCli ?? findCli)(provider, env);
          if (provider === "claude") {
            if (!executable) return [];
            options = await (deps.readClaudeModels ?? readClaudeModels)(env).catch(claudeFallback);
            if (!options.length) options = claudeFallback();
          } else if (!executable) {
            if (provider === "gemini") return [];
            const hasAccount = state && (state.systemAuthenticated || state.accounts.length > 0 || state.activeAccountId !== "system");
            if (!hasAccount) return [];
            const label = brainProviderLabels[provider].en;
            options = [{ ...defaultOption(provider, `${label}（默认）`, `${label} (default)`), unavailableReason: `请先安装 ${provider} CLI` }];
          } else {
            options = await (provider === "gemini" ? geminiModels(env) : openCodeModels(env));
          }
        }
      }
      const labels = brainProviderLabels[provider];
      return options.map((option) => ({ ...option, provider, catalogSource: option.catalogSource ?? "cli",
        providerLabel: labels.zh, providerLabelEn: labels.en,
        ...(accountId ? { accountId } : {}), ...(accountLabel ? { accountLabel } : {}),
      }));
    } catch {
      // A broken account, CLI probe or Keychain slot only affects its own provider.
      return [];
    }
  }));
  const seen = new Set<string>();
  return groups.flat().filter((option) => {
    const key = `${option.provider}\0${option.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Rebuild on every request so account switches, settings and cached discoveries are reflected. */
export class BrainModelCatalogService {
  constructor(private readonly deps: BrainModelCatalogDeps) {}
  invalidate(): void {
    antigravityCache.clear();
    antigravityLastGood.clear();
  }
  get(): Promise<BrainModelOption[]> { return buildBrainModelCatalog(this.deps); }
}
