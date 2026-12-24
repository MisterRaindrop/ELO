// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import type {
  DetectedExternalBrowserProfile,
  ExternalBrowserFamily,
} from "../../../shared/browser-cookies/types";
import type { DetectedBrowserResolved } from "../contracts";

/** An IPC profile identifier is a single directory name, never a path. */
export function isSafeProfileDirectory(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    value !== "." &&
    value !== ".." &&
    !/[/\\\0]/u.test(value)
  );
}

function isDescendant(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

/**
 * Check each existing path separately, including sidecars. A file in an
 * approved directory can itself be a symlink to a different tree.
 */
export function isProfilePathContained(root: string, candidate: string): boolean {
  if (!isAbsolute(root) || !isAbsolute(candidate) || !isDescendant(root, candidate)) return false;
  if (candidate.split(sep).includes("..")) return false;
  try {
    return isDescendant(realpathSync.native(root), realpathSync.native(candidate));
  } catch {
    return false;
  }
}

export interface ChromiumBrowserDefinition {
  family: Exclude<ExternalBrowserFamily, "firefox">;
  label: string;
  keychainService: string;
  keychainAccount: string;
  macRoot: string;
  experimental?: boolean;
}

export const CHROMIUM_BROWSER_DEFS: readonly ChromiumBrowserDefinition[] = [
  {
    family: "chrome",
    label: "Google Chrome",
    keychainService: "Chrome Safe Storage",
    keychainAccount: "Chrome",
    macRoot: "Google/Chrome",
  },
  {
    family: "edge",
    label: "Microsoft Edge",
    keychainService: "Microsoft Edge Safe Storage",
    keychainAccount: "Microsoft Edge",
    macRoot: "Microsoft Edge",
  },
  {
    family: "arc",
    label: "Arc",
    keychainService: "Arc Safe Storage",
    keychainAccount: "Arc",
    macRoot: "Arc/User Data",
  },
  {
    family: "brave",
    label: "Brave",
    keychainService: "Brave Safe Storage",
    keychainAccount: "Brave",
    macRoot: "BraveSoftware/Brave-Browser",
  },
  {
    family: "chromium",
    label: "Chromium",
    keychainService: "Chromium Safe Storage",
    keychainAccount: "Chromium",
    macRoot: "Chromium",
    experimental: true,
  },
  {
    family: "vivaldi",
    label: "Vivaldi",
    keychainService: "Vivaldi Safe Storage",
    keychainAccount: "Vivaldi",
    macRoot: "Vivaldi",
    experimental: true,
  },
  {
    family: "comet",
    label: "Comet",
    keychainService: "Comet Safe Storage",
    keychainAccount: "Comet",
    macRoot: "Comet",
    experimental: true,
  },
  {
    family: "helium",
    label: "Helium",
    keychainService: "Helium Storage Key",
    keychainAccount: "Helium",
    macRoot: "net.imput.helium",
    experimental: true,
  },
];

export const BROWSER_FAMILY_LABELS: Record<ExternalBrowserFamily, string> = {
  chrome: "Google Chrome",
  edge: "Microsoft Edge",
  arc: "Arc",
  brave: "Brave",
  chromium: "Chromium",
  vivaldi: "Vivaldi",
  comet: "Comet",
  helium: "Helium",
  firefox: "Firefox",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRegularFileContained(root: string, candidate: string): boolean {
  if (!isProfilePathContained(root, candidate)) return false;
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function resolveChromiumCookiesPath(browserRoot: string, profileDir: string): string | null {
  if (!isSafeProfileDirectory(profileDir)) return null;
  const profilePath = join(browserRoot, profileDir);
  if (!isProfilePathContained(browserRoot, profilePath)) return null;
  const modern = join(profilePath, "Network", "Cookies");
  if (isRegularFileContained(browserRoot, modern)) return modern;
  const legacy = join(profilePath, "Cookies");
  if (isRegularFileContained(browserRoot, legacy)) return legacy;
  return null;
}

export function discoverChromiumProfiles(browserRoot: string): {
  profiles: DetectedExternalBrowserProfile[];
  preferredDirectories: string[];
} {
  try {
    const localStatePath = join(browserRoot, "Local State");
    if (!isRegularFileContained(browserRoot, localStatePath)) {
      return { profiles: [{ name: "Default", directory: "Default" }], preferredDirectories: ["Default"] };
    }
    const parsed: unknown = JSON.parse(readFileSync(localStatePath, "utf8"));
    const profileSection = isRecord(parsed) && isRecord(parsed.profile) ? parsed.profile : null;
    const infoCache = profileSection && isRecord(profileSection.info_cache) ? profileSection.info_cache : null;
    if (!infoCache) {
      return { profiles: [{ name: "Default", directory: "Default" }], preferredDirectories: ["Default"] };
    }
    const profiles: DetectedExternalBrowserProfile[] = [];
    for (const [dir, rawInfo] of Object.entries(infoCache)) {
      if (!isSafeProfileDirectory(dir)) continue;
      const meta = isRecord(rawInfo) ? rawInfo : null;
      const name = typeof meta?.name === "string" && meta.name.trim() ? meta.name.trim() : dir;
      const account =
        typeof meta?.user_name === "string" && meta.user_name.trim() ? meta.user_name.trim() : undefined;
      profiles.push(account ? { name, directory: dir, account } : { name, directory: dir });
    }
    const preferred: string[] = [];
    const seen = new Set<string>();
    const addPreferred = (v: unknown): void => {
      if (isSafeProfileDirectory(v) && !seen.has(v)) {
        seen.add(v);
        preferred.push(v);
      }
    };
    addPreferred(profileSection?.last_used);
    if (Array.isArray(profileSection?.last_active_profiles)) {
      for (const entry of profileSection.last_active_profiles) addPreferred(entry);
    }
    return {
      profiles: profiles.length > 0 ? profiles : [{ name: "Default", directory: "Default" }],
      preferredDirectories: preferred,
    };
  } catch {
    return { profiles: [{ name: "Default", directory: "Default" }], preferredDirectories: ["Default"] };
  }
}

export interface BrowserDiscoveryEnv {
  platform?: NodeJS.Platform;
  homeDir?: string;
}

function macAppSupportRoot(homeDir: string): string {
  return join(homeDir, "Library", "Application Support");
}

function detectMacChromiumBrowser(
  def: ChromiumBrowserDefinition,
  homeDir: string,
  requestedProfile?: string,
): DetectedBrowserResolved | null {
  const rootPath = join(macAppSupportRoot(homeDir), def.macRoot);
  if (!existsSync(rootPath)) return null;

  const { profiles, preferredDirectories } = discoverChromiumProfiles(rootPath);
  const availableProfiles = profiles.filter((p) => resolveChromiumCookiesPath(rootPath, p.directory) !== null);
  if (availableProfiles.length === 0) return null;

  const preferredOrder = [
    ...(requestedProfile ? [requestedProfile] : []),
    ...preferredDirectories,
    ...availableProfiles.map((p) => p.directory),
  ];

  let chosenDir: string | null = null;
  let cookiesPath: string | null = null;
  for (const dir of preferredOrder) {
    if (requestedProfile && dir !== requestedProfile) continue;
    const found = resolveChromiumCookiesPath(rootPath, dir);
    if (found) {
      chosenDir = dir;
      cookiesPath = found;
      break;
    }
  }
  if (!chosenDir || !cookiesPath) return null;

  return {
    family: def.family,
    label: def.label,
    ...(def.experimental ? { experimental: true } : {}),
    profiles: availableProfiles,
    selectedProfile: chosenDir,
    cookiesPath,
    rootPath,
    keychainService: def.keychainService,
    keychainAccount: def.keychainAccount,
  };
}

function parseFirefoxProfilesIni(firefoxRoot: string): Array<{
  name: string;
  directory: string;
  folder: string;
  isDefault: boolean;
}> {
  const iniPath = join(firefoxRoot, "profiles.ini");
  if (!isRegularFileContained(firefoxRoot, iniPath)) return [];
  const raw = readFileSync(iniPath, "utf8");
  const sections: Array<Record<string, string>> = [];
  let current: Record<string, string> | null = null;
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      current = { __section: trimmed.slice(1, -1) };
      sections.push(current);
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (eq > 0 && current) {
      current[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
  }

  const results: Array<{ name: string; directory: string; folder: string; isDefault: boolean }> = [];
  for (const sec of sections) {
    if (!sec.__section?.startsWith("Profile") || !sec.Path) continue;
    const isRelative = sec.IsRelative !== "0";
    const folder = isRelative ? join(firefoxRoot, sec.Path) : sec.Path;
    if (!isProfilePathContained(firefoxRoot, folder)) continue;
    const dirSegment = sec.Path.split(/[\\/]/u).filter(Boolean).at(-1) ?? "";
    if (!isSafeProfileDirectory(dirSegment)) continue;
    results.push({
      name: sec.Name?.trim() || dirSegment,
      directory: dirSegment,
      folder,
      isDefault: sec.Default === "1",
    });
  }

  results.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  return results;
}

function detectMacFirefoxBrowser(
  homeDir: string,
  requestedProfile?: string,
): DetectedBrowserResolved | null {
  const firefoxRoot = join(macAppSupportRoot(homeDir), "Firefox");
  if (!existsSync(firefoxRoot)) return null;
  const discovered = parseFirefoxProfilesIni(firefoxRoot);
  const available = discovered.filter((entry) => {
    const dbPath = join(entry.folder, "cookies.sqlite");
    if (!isRegularFileContained(firefoxRoot, dbPath)) return false;
    const walPath = `${dbPath}-wal`;
    if (existsSync(walPath) && !isProfilePathContained(firefoxRoot, walPath)) return false;
    return true;
  });
  if (available.length === 0) return null;

  const chosen = requestedProfile
    ? available.find((entry) => entry.directory === requestedProfile)
    : available[0];
  if (!chosen) return null;

  return {
    family: "firefox",
    label: "Firefox",
    profiles: available.map(({ name, directory }) => ({ name, directory })),
    selectedProfile: chosen.directory,
    cookiesPath: join(chosen.folder, "cookies.sqlite"),
    rootPath: firefoxRoot,
    profileFolders: new Map(available.map(({ directory, folder }) => [directory, folder])),
  };
}

export function detectInstalledBrowsersOnDisk(env?: BrowserDiscoveryEnv): DetectedBrowserResolved[] {
  const platform = env?.platform ?? process.platform;
  if (platform !== "darwin") return [];
  const homeDir = env?.homeDir ?? homedir();
  const found: DetectedBrowserResolved[] = [];
  for (const def of CHROMIUM_BROWSER_DEFS) {
    const detected = detectMacChromiumBrowser(def, homeDir);
    if (detected) found.push(detected);
  }
  const firefox = detectMacFirefoxBrowser(homeDir);
  if (firefox) found.push(firefox);
  return found;
}

export function resolveBrowserProfileOnDisk(
  family: ExternalBrowserFamily,
  profileDirectory?: string,
  env?: BrowserDiscoveryEnv,
): DetectedBrowserResolved | null {
  const platform = env?.platform ?? process.platform;
  if (platform !== "darwin") return null;
  if (profileDirectory !== undefined && !isSafeProfileDirectory(profileDirectory)) return null;
  const homeDir = env?.homeDir ?? homedir();
  if (family === "firefox") {
    return detectMacFirefoxBrowser(homeDir, profileDirectory);
  }
  const def = CHROMIUM_BROWSER_DEFS.find((entry) => entry.family === family);
  if (!def) return null;
  return detectMacChromiumBrowser(def, homeDir, profileDirectory);
}
