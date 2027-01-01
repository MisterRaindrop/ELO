import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { modelOptionSchema, modelOptionsSchema } from "../../shared/model-catalog-cache";
import { CatalogCacheFile } from "../catalog-cache-file";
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

function runAntigravityModels(
  env: NodeJS.ProcessEnv,
  executable: string,
  timeoutMs = ANTIGRAVITY_MODELS_TIMEOUT_MS,
): Promise<BrainModelOption[]> {
  return new Promise<BrainModelOption[]>((resolve, reject) => {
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
}

async function readAntigravityModels(env: NodeJS.ProcessEnv, executable: string, timeoutMs?: number): Promise<BrainModelOption[]> {
  const cached = antigravityCache.get(executable);
  if (cached && cached.expiresAt > Date.now()) return cached.models;
  const models = runAntigravityModels(env, executable, timeoutMs);
  const entry = { expiresAt: Date.now() + 5 * 60_000, models };
  antigravityCache.set(executable, entry);
  try {
    const rows = await models;
    if (rows.length) {
      if (antigravityCache.get(executable) === entry) antigravityLastGood.set(executable, rows);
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

function antigravityOptions(rows: BrainModelOption[]): BrainModelOption[] {
  const provider = "antigravity";
  const labels = brainProviderLabels[provider];
  const ids = new Set<string>();
  const options = [defaultOption(provider, "Antigravity（默认）", "Antigravity (default)")];
  for (const option of rows) {
    if (!option.id.trim() || ids.has(option.id)) continue;
    ids.add(option.id);
    options.push({ ...option, isDefault: false,
      supportedEfforts: fixedEffortForModel(provider, option.id) ? [] : option.supportedEfforts });
  }
  return options.map((option) => ({ ...option, provider, catalogSource: "cli", providerLabel: labels.zh, providerLabelEn: labels.en }));
}

/** Read-only aggregation: API catalogs stay cache-only; AGY discovery is cached for five minutes. */
export async function buildBrainModelCatalog(deps: BrainModelCatalogDeps): Promise<BrainModelOption[]> {
  return aggregate(deps, (env, executable) => deps.readAntigravityModels
    ? deps.readAntigravityModels(env)
    : readAntigravityModels(env, executable, deps.antigravityTimeoutMs));
}

async function aggregate(
  deps: BrainModelCatalogDeps,
  discover: (env: NodeJS.ProcessEnv, executable: string) => Promise<BrainModelOption[]>,
  isCurrent: () => boolean = () => true,
): Promise<BrainModelOption[]> {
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
    // A lookup for a different endpoint resets the shared plugin discovery cache.
    if (hasKey && isCurrent()) {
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
        return antigravityOptions(await discover(env, executable).catch(() => []));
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

export interface BrainModelCatalogOptions extends BrainModelCatalogDeps {
  cacheFile?: string;
  antigravityTtlMs?: number;
  catalogTtlMs?: number;
  nonBlockingAntigravity?: boolean;
  /** Chat hosts may only launch agy models on explicit user requests. */
  manualAntigravity?: boolean;
  onUpdated?: (options: BrainModelOption[]) => void;
  now?: () => number;
}

const diskSchema = z.strictObject({
  version: z.literal(1),
  updatedAt: z.number(),
  antigravityByExecutable: z.record(z.string().regex(/^[a-f0-9]{64}$/u), z.strictObject({ fetchedAt: z.number(), models: modelOptionsSchema })),
  catalog: modelOptionsSchema.optional(),
});
// Keep executable paths (including user and environment-specific directories) off disk.
function executableKey(executable: string): string {
  return createHash("sha256").update(executable).digest("hex");
}

type Discovery = { fetchedAt: number; models: BrainModelOption[] };
type Catalog = { fingerprint: string; at: number; options: BrainModelOption[]; executable?: string };
type Build = { fingerprint: string; refresh: boolean };

function replaceAntigravity(options: BrainModelOption[], rows: BrainModelOption[]): void {
  const first = options.findIndex((row) => row.provider === "antigravity");
  const count = options.filter((row) => row.provider === "antigravity").length;
  if (first >= 0) options.splice(first, count, ...antigravityOptions(rows));
}

export class BrainModelCatalogService {
  private readonly disk: CatalogCacheFile<z.infer<typeof diskSchema>>;
  private readonly now: () => number;
  private readonly nonBlocking: boolean;
  private readonly discoveries = new Map<string, Discovery>();
  private readonly refreshing = new Map<string, Promise<void>>();
  private loading?: Promise<void>;
  private generation = 0;
  private pending?: { request: Build; promise: Promise<BrainModelOption[]> };
  private catalog?: Catalog;
  private lastOptions?: BrainModelOption[];

  constructor(private readonly deps: BrainModelCatalogOptions) {
    this.now = deps.now ?? Date.now;
    this.nonBlocking = deps.nonBlockingAntigravity ?? true;
    this.disk = new CatalogCacheFile(deps.cacheFile, diskSchema);
  }

  private async restore(): Promise<void> {
    const saved = await this.disk.read();
    if (!saved) return;
    // Recheck account and plugin availability on restart, even for recent snapshots.
    this.lastOptions = saved.catalog;
    for (const [key, entry] of Object.entries(saved.antigravityByExecutable)) {
      if (entry.models.length && entry.models.every((row) => row.provider === "antigravity" && row.id.trim())) {
        this.discoveries.set(key, { ...entry, fetchedAt: this.generation ? -1 : entry.fetchedAt });
      }
    }
  }

  invalidate(): void {
    this.generation++;
    this.catalog = undefined;
    this.pending = undefined;
    this.refreshing.clear();
    for (const entry of this.discoveries.values()) entry.fetchedAt = -1;
    // Also expire the disk snapshot if we quit before the next successful probe.
    void this.disk.update((saved) => {
      for (const entry of Object.values(saved.antigravityByExecutable)) entry.fetchedAt = -1;
    });
  }

  async warmup(): Promise<void> {
    await this.read(false, true).catch(() => undefined);
  }

  get({ refresh = false }: { refresh?: boolean } = {}): Promise<BrainModelOption[]> {
    return this.read(refresh, this.nonBlocking);
  }

  get discoveryPending(): boolean {
    return Boolean(this.catalog?.executable && this.refreshing.has(this.catalog.executable));
  }

  /** Phones do not receive Electron pushes. Preserve the array contract and mark only the AGY default. */
  async mobileOptions(refresh = false): Promise<(BrainModelOption & { discoveryPending?: true })[]> {
    const options = await this.get({ refresh });
    const current = this.catalog ? structuredClone(this.catalog.options) : options;
    if (!this.discoveryPending) return current;
    return current.map((row) => row.provider === "antigravity" && row.isDefault ? { ...row, discoveryPending: true } : row);
  }

  private async read(refresh: boolean, nonBlocking: boolean): Promise<BrainModelOption[]> {
    if (this.deps.cacheFile) await (this.loading ??= this.restore());
    let settings: PluginModelSettings;
    try { settings = readPluginModelSettings(this.deps.pluginModelSettings?.()); }
    catch { settings = defaultPluginModelSettings; }
    const fingerprint = JSON.stringify([this.generation, settings]);
    const cached = this.catalog;
    if (!refresh && cached?.fingerprint === fingerprint && this.now() >= cached.at && this.now() - cached.at < (this.deps.catalogTtlMs ?? 15_000)) {
      if (cached.executable && this.shouldDiscover(cached.executable)) void this.discover(cached.executable);
      return structuredClone(cached.options);
    }
    if (this.pending?.request.fingerprint === fingerprint) {
      this.pending.request.refresh ||= refresh;
      return structuredClone(await this.pending.promise);
    }
    const request = { fingerprint, refresh };
    const build = { request, promise: this.build(request, settings, nonBlocking) };
    this.pending = build;
    try {
      const options = await build.promise;
      return structuredClone(options);
    } finally {
      if (this.pending === build) this.pending = undefined;
    }
  }

  private shouldDiscover(executable: string): boolean {
    if (this.deps.manualAntigravity) return false;
    const entry = this.discoveries.get(executableKey(executable));
    if (!entry || entry.fetchedAt < 0) return true;
    const age = this.now() - entry.fetchedAt;
    return age < 0 || age >= (this.deps.antigravityTtlMs ?? 10 * 60_000);
  }

  private async build(build: Build, settings: PluginModelSettings, nonBlocking: boolean): Promise<BrainModelOption[]> {
    let source: { executable: string; env: NodeJS.ProcessEnv; entry?: Discovery } | undefined;
    let waited = false;
    const raw = await aggregate({ ...this.deps, pluginModelSettings: () => settings }, async (env, executable) => {
      if (this.pending?.request !== build) return [];
      if (!nonBlocking && !this.deps.manualAntigravity && !this.discoveries.has(executableKey(executable)) && !build.refresh) {
        waited = true;
        await this.discover(executable, env);
      }
      source = { executable, env, entry: this.discoveries.get(executableKey(executable)) };
      return source.entry?.models ?? [];
    }, () => this.pending?.request === build);
    // A superseded caller must not deliver a stale configuration to a new renderer.
    if (this.pending?.request !== build) return this.pending?.promise ?? this.catalog?.options ?? [];
    const options = raw.flatMap((row) => {
      const parsed = modelOptionSchema.safeParse(row);
      return parsed.success ? [parsed.data] : [];
    });
    if (!options.length) return this.catalog?.options ?? [];
    const catalog = { fingerprint: build.fingerprint, at: this.now(), executable: source?.executable, options };
    // An earlier probe can finish while the other providers are still being read.
    const latest = source && this.discoveries.get(executableKey(source.executable));
    if (latest && source?.entry !== latest) replaceAntigravity(options, latest.models);
    this.catalog = catalog;
    this.publish(catalog);
    if (source && !waited && (build.refresh || this.shouldDiscover(source.executable))) {
      void this.discover(source.executable, source.env);
    }
    return options;
  }

  /** Only the service owns these in-flight probes. Direct buildBrainModelCatalog callers keep their own cache. */
  private discover(executable: string, env?: NodeJS.ProcessEnv): Promise<void> {
    const pending = this.refreshing.get(executable);
    if (pending) return pending;
    const generation = this.generation;
    const probe = (async () => {
      const environment = env ?? await (this.deps.loginEnv ?? loginEnvironment)();
      if (this.generation !== generation) return;
      const raw = this.deps.readAntigravityModels
        ? await this.deps.readAntigravityModels(environment)
        : await runAntigravityModels(environment, executable, this.deps.antigravityTimeoutMs);
      if (this.generation !== generation) return;
      const rows = modelOptionsSchema.parse(raw);
      if (!rows.length || !rows.every((row) => row.provider === "antigravity" && row.id.trim())) return;
      this.discoveries.set(executableKey(executable), { fetchedAt: this.now(), models: rows });
      const current = this.catalog;
      if (current?.executable !== executable) {
        this.persist();
        return;
      }
      // Replace just this provider in contract order. No second PATH scan or Keychain lookup.
      current.options = [...current.options];
      replaceAntigravity(current.options, rows);
      this.publish(current, true);
    })().catch(() => undefined).finally(() => {
      if (this.refreshing.get(executable) === probe) this.refreshing.delete(executable);
    });
    this.refreshing.set(executable, probe);
    return probe;
  }

  private persist(): void {
    void this.disk.write({ version: 1, updatedAt: this.now(),
      antigravityByExecutable: Object.fromEntries(this.discoveries), catalog: this.lastOptions });
  }

  private publish(catalog: Catalog, fetched = false): void {
    const previous = this.lastOptions;
    const changed = !isDeepStrictEqual(previous, catalog.options);
    this.lastOptions = catalog.options;
    if (changed || fetched) this.persist();
    if (previous && changed) this.deps.onUpdated?.(structuredClone(catalog.options));
  }
}
