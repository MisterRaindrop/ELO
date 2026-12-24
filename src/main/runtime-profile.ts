import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { build, name } from "../../package.json";
import { MOSHI_HOME_DIR_NAME } from "../shared/moshi-paths";

const officialAppId = "com.misterraindrop.moshihub";
const officialPackageName = "moshi-hub";
export const OFFICIAL_UPDATE_REPOSITORY = { owner: "MisterRaindrop", repo: "ELO" } as const;

export interface GitHubUpdateRepository {
  owner: string;
  repo: string;
  host?: string;
  private?: boolean;
  tagNamePrefix?: string;
  vPrefixedTagName?: boolean;
}

interface ProductPackageMetadata {
  name?: string;
  productName?: string;
  eloAppId?: string;
  build?: { appId?: string; productName?: string; publish?: unknown };
}

const bundledPackage: ProductPackageMetadata = { name, build };

export interface ProductIdentity {
  official: boolean;
  appId: string;
  appName: string;
  profileDirName: string;
  keychainService: string;
  updateRepository?: GitHubUpdateRepository;
}

export interface ProductIdentityOptions {
  packageMetadata?: ProductPackageMetadata;
  /** Application root from Electron, including the packaged app.asar when present. */
  appPath?: string;
  /** Effective app ID when the packager supplies it separately from package.json. */
  appId?: string;
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string;
}

function productPackage(appPath: string | undefined, resourcesPath: string | undefined): ProductPackageMetadata {
  const roots = appPath ? [appPath] : resourcesPath ? [join(resourcesPath, "app.asar"), join(resourcesPath, "app")] : [];
  for (const root of roots) {
    try {
      // electron-builder retains the name and extraMetadata in app.asar, and strips build.
      const installed = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as ProductPackageMetadata;
      return { ...bundledPackage, ...installed };
    } catch {
      // Try the unpacked app or the bundled source metadata.
    }
  }
  return bundledPackage;
}

function packagedPublish(resourcesPath: string | undefined): unknown {
  if (!resourcesPath) return undefined;
  try {
    const yaml = readFileSync(join(resourcesPath, "app-update.yml"), "utf8");
    // Resolve the same YAML parser electron-updater bundles, including nested installs.
    const require = createRequire(import.meta.url);
    const { load } = createRequire(require.resolve("electron-updater"))("js-yaml") as { load(source: string): unknown };
    return load(yaml) ?? null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
  }
}

function githubRepository(publish: unknown): GitHubUpdateRepository | undefined {
  // electron-builder uses the first provider for app-update.yml.
  const value: unknown = Array.isArray(publish) ? publish[0] : publish;
  if (!value || typeof value !== "object") return undefined;
  const config = value as Partial<GitHubUpdateRepository> & { provider?: unknown; protocol?: unknown };
  if (config.provider !== "github" || (config.protocol != null && config.protocol !== "https")) return undefined;
  const owner = typeof config.owner === "string" ? config.owner.trim() : "";
  const repo = typeof config.repo === "string" ? config.repo.trim() : "";
  if (!/^[a-z0-9-]+$/iu.test(owner) || !/^[a-z0-9_.-]+$/iu.test(repo) || repo === "." || repo === "..") {
    return undefined;
  }
  let host: string | undefined;
  if (config.host != null) {
    if (typeof config.host !== "string" || !/^[a-z0-9.-]+(?::\d+)?$/iu.test(config.host)) return undefined;
    try {
      host = new URL(`https://${config.host}`).host;
    } catch {
      return undefined;
    }
  }
  return {
    owner,
    repo,
    ...(host && host !== "github.com" && host !== "api.github.com" ? { host } : {}),
    ...(typeof config.private === "boolean" ? { private: config.private } : {}),
    ...(typeof config.tagNamePrefix === "string" ? { tagNamePrefix: config.tagNamePrefix } : {}),
    ...(typeof config.vPrefixedTagName === "boolean" ? { vPrefixedTagName: config.vPrefixedTagName } : {}),
  };
}

function repositoryKey(repository: GitHubUpdateRepository | undefined): string | undefined {
  if (!repository) return undefined;
  return `${repository.host ?? "github.com"}/${repository.owner}/${repository.repo}`.toLowerCase();
}

export function githubReleasesUrl(repository: GitHubUpdateRepository): string {
  return `https://${repository.host ?? "github.com"}/${repository.owner}/${repository.repo}/releases`;
}

export function resolveProductIdentity({
  env = process.env,
  resourcesPath = process.resourcesPath,
  appPath,
  packageMetadata = productPackage(appPath, resourcesPath),
  appId,
}: ProductIdentityOptions = {}): ProductIdentity {
  const packageName = packageMetadata.name?.trim().toLowerCase();
  const configuredAppId = (env.ELO_APP_ID?.trim() || appId || packageMetadata.eloAppId || packageMetadata.build?.appId)
    ?.trim().toLowerCase();
  const stockIdentity = configuredAppId === officialAppId && (!packageName || packageName === officialPackageName);
  const packaged = packagedPublish(resourcesPath);
  const publish = packaged === undefined ? packageMetadata.build?.publish : packaged;
  const configuredRepository = publish === undefined && stockIdentity
    ? OFFICIAL_UPDATE_REPOSITORY
    : githubRepository(publish);
  const updateOwner = env.ELO_UPDATE_OWNER?.trim();
  const updateRepo = env.ELO_UPDATE_REPO?.trim();
  const hasUpdateOverride = Boolean(updateOwner || updateRepo);
  const updateRepository = hasUpdateOverride
    ? githubRepository({
        provider: "github",
        owner: updateOwner || configuredRepository?.owner,
        repo: updateRepo || configuredRepository?.repo,
      })
    : configuredRepository;
  const officialRepository = repositoryKey(OFFICIAL_UPDATE_REPOSITORY);
  const configuredKey = repositoryKey(configuredRepository);
  const updateKey = repositoryKey(updateRepository);
  const official = stockIdentity
    && configuredKey === officialRepository
    && updateKey === officialRepository;
  if (official) {
    return {
      official,
      appId: officialAppId,
      appName: "ELO",
      profileDirName: officialPackageName,
      keychainService: "com.moshihub.credentials",
      updateRepository,
    };
  }

  const customAppId = configuredAppId && configuredAppId !== officialAppId ? configuredAppId : undefined;
  const customPackageName = packageName && packageName !== officialPackageName ? packageName : undefined;
  const forkRepository = configuredKey === officialRepository ? updateKey : configuredKey ?? updateKey;
  const namespace = customAppId ? `appId:${customAppId}`
    : customPackageName ? `package:${customPackageName}`
    : `repository:${forkRepository ?? "unconfigured"}`;
  const hash = shortProfileHash(namespace);
  const forkId = `com.elo.fork.${hash}`;
  const name = (packageMetadata.productName || packageMetadata.build?.productName || customPackageName || "ELO")
    .replace(/[^\p{L}\p{N} _.-]+/gu, "-").trim().slice(0, 48);
  return {
    official,
    appId: customAppId && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/u.test(customAppId) ? customAppId : forkId,
    appName: `${name} (${hash})`,
    profileDirName: `elo-fork-${hash}`,
    keychainService: `${forkId}.credentials`,
    updateRepository: updateKey === officialRepository && !(updateOwner && updateRepo)
      ? undefined
      : updateRepository,
  };
}

export interface RuntimeProfile {
  development: boolean;
  appName: string;
  userDataDirectoryName: string;
  keychainService: string;
  sshControlDirectoryPrefix: string;
  localVoiceAgentName?: string;
  testMode?: true;
}

export function testProfileRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const directory = env.MOSHI_TEST_PROFILE_DIR?.trim();
  return directory ? resolve(directory) : undefined;
}

function shortProfileHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

export function resolveTestProfileId(root: string, id?: string): string {
  const name = id?.trim();
  return name && /^[a-z0-9_-]{1,24}$/iu.test(name)
    ? name
    : shortProfileHash(name || root);
}

/** Allow only display/locale settings and profile-owned paths into the process tree. */
export function isolatedTestEnvironment(root: string, source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {
    HOME: join(root, "home"),
    MOSHI_HOME: join(root, "home", MOSHI_HOME_DIR_NAME),
    CFFIXED_USER_HOME: join(root, "home"),
    TMPDIR: join(root, "tmp"),
    TMP: join(root, "tmp"),
    TEMP: join(root, "tmp"),
    TMUX_TMPDIR: join(root, "tmp"),
    XDG_CACHE_HOME: join(root, "home", ".cache"),
    XDG_CONFIG_HOME: join(root, "home", ".config"),
    XDG_DATA_HOME: join(root, "home", ".local", "share"),
    XDG_STATE_HOME: join(root, "home", ".local", "state"),
    XDG_RUNTIME_DIR: join(root, "tmp", "xdg"),
    GIT_CONFIG_NOSYSTEM: "1",
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    SHELL: "/bin/bash",
    MOSHI_TEST_PROFILE_DIR: root,
    MOSHI_TEST_PROFILE_ID: resolveTestProfileId(root, source.MOSHI_TEST_PROFILE_ID),
  };
  for (const key of [
    "DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "LANG", "LC_ALL", "LC_CTYPE",
    "TERM", "TZ", "USER", "LOGNAME", "MOSHI_TEST_MODE", "MOSHI_TEST_DIALOG_PATH",
  ]) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

const productionProfile: RuntimeProfile = {
  development: false,
  appName: "ELO",
  userDataDirectoryName: "moshi-hub",
  keychainService: "com.moshihub.credentials",
  sshControlDirectoryPrefix: "moshi-hub",
};

const developmentProfile: RuntimeProfile = {
  development: true,
  appName: "ELO Dev",
  userDataDirectoryName: "moshi-hub-dev",
  keychainService: "com.moshihub.dev.credentials",
  sshControlDirectoryPrefix: "moshi-hub-dev",
};

const developmentProfile2: RuntimeProfile = {
  development: true,
  appName: "ELO Dev2",
  userDataDirectoryName: "moshi-hub-dev2",
  keychainService: "com.moshihub.dev2.credentials",
  sshControlDirectoryPrefix: "moshi-hub-dev2",
};

const focusDevelopmentProfile: RuntimeProfile = {
  development: true,
  appName: "ELO Focus Dev",
  userDataDirectoryName: "moshi-hub-focus-dev",
  keychainService: "com.moshihub.focus-dev.credentials",
  sshControlDirectoryPrefix: "moshi-hub-focus-dev",
};

export function tempWorkspaceMigrationRoots(
  documentsDir: string,
  profile: Pick<RuntimeProfile, "appName"> & Partial<Pick<RuntimeProfile, "userDataDirectoryName">>,
): string[] {
  const roots = [join(documentsDir, profile.appName, "工作区")];
  if (profile.userDataDirectoryName?.startsWith("elo-fork-")) return roots;
  const legacyAppName = profile.appName.replace(/^ELO\b/u, "Moshi Hub");
  if (legacyAppName !== profile.appName) {
    roots.push(join(documentsDir, legacyAppName, "工作区"));
  }
  return roots;
}

export function resolveRuntimeProfile(
  rendererUrl: string | undefined,
  developmentSlot?: string,
  applicationVersion?: string,
  testProfileId?: string,
  identity: ProductIdentity = resolveProductIdentity(),
): RuntimeProfile {
  const base = resolveBaseProfile(rendererUrl, developmentSlot, applicationVersion, testProfileId);
  if (identity.official) return base;

  const suffix = base.userDataDirectoryName.slice(officialPackageName.length);
  const name = identity.profileDirName + suffix;
  return {
    ...base,
    appName: identity.appName + base.appName.slice("ELO".length),
    userDataDirectoryName: name,
    keychainService: suffix
      ? identity.keychainService.replace(/\.credentials$/u, `.${suffix.slice(1)}.credentials`)
      : identity.keychainService,
    sshControlDirectoryPrefix: name,
    localVoiceAgentName: name,
  };
}

function resolveBaseProfile(
  rendererUrl: string | undefined,
  developmentSlot?: string,
  applicationVersion?: string,
  testProfileId?: string,
): RuntimeProfile {
  if (testProfileId?.trim()) {
    const id = resolveTestProfileId("", testProfileId);
    const name = `moshi-hub-test-${id}`;
    return {
      development: Boolean(rendererUrl),
      testMode: true,
      appName: `ELO Test ${id}`,
      userDataDirectoryName: name,
      keychainService: `com.moshihub.test.${id}.credentials`,
      sshControlDirectoryPrefix: name,
    };
  }
  if (/^\d+\.\d+\.\d+-preview\.\d+$/u.test(applicationVersion ?? "")) return {
    development: true,
    appName: "ELO Preview",
    userDataDirectoryName: "moshi-hub-preview",
    keychainService: "com.moshihub.preview.credentials",
    sshControlDirectoryPrefix: "moshi-hub-preview",
    localVoiceAgentName: "moshi-local-preview",
  };
  if (/^\d+\.\d+\.\d+-voice-test\.\d+$/u.test(applicationVersion ?? "")) return {
    development: true,
    appName: "ELO Voice Test",
    userDataDirectoryName: "moshi-hub-voice-test",
    keychainService: "com.moshihub.voice-test.credentials",
    sshControlDirectoryPrefix: "moshi-hub-voice-test",
    localVoiceAgentName: "moshi-local-voice-test",
  };
  if (!rendererUrl) return productionProfile;
  if (developmentSlot === "5") return {
    development: true,
    appName: "ELO V5",
    userDataDirectoryName: "moshi-hub-v5",
    keychainService: "com.moshihub.v5.credentials",
    sshControlDirectoryPrefix: "moshi-hub-v5",
  };
  if (developmentSlot === "6") return {
    development: true,
    appName: "ELO Local Voice",
    userDataDirectoryName: "moshi-hub-local-voice",
    keychainService: "com.moshihub.local-voice.credentials",
    sshControlDirectoryPrefix: "moshi-hub-local-voice",
  };
  if (developmentSlot === "focus") return focusDevelopmentProfile;
  if (developmentSlot === "4") return {
    development: true,
    appName: "ELO V4",
    userDataDirectoryName: "moshi-hub-v4-dev",
    keychainService: "com.moshihub.v4.dev.credentials",
    sshControlDirectoryPrefix: "moshi-hub-v4-dev",
  };
  if (developmentSlot === "2") return developmentProfile2;
  const customSlot = developmentSlot?.trim().toLowerCase().replace(/[^a-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 32);
  if (customSlot && customSlot !== "dev") {
    return {
      development: true,
      appName: `ELO ${customSlot}`,
      userDataDirectoryName: `moshi-hub-${customSlot}`,
      keychainService: `com.moshihub.${customSlot}.credentials`,
      sshControlDirectoryPrefix: `moshi-hub-${customSlot}`,
    };
  }
  return developmentProfile;
}
