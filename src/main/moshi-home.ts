import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { MOSHI_HOME_DIR_NAME } from "../shared/moshi-paths";

export {
  MOSHI_HOME_DIR_NAME,
  MOSHI_HOME_RELATIVE,
  PYTHON_MOSHI_HOME,
  SHELL_MOSHI_HOME,
} from "../shared/moshi-paths";

export interface ResolveMoshiHomeOptions {
  /** Explicit home directory override (used by tests and per-user callers). */
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Resolves the local `.moshi` root directory with defense-in-depth QA/test isolation:
 * 1. Explicit `homeDir` option (if provided) → `<homeDir>/.moshi`.
 * 2. Explicit `MOSHI_HOME` environment variable → `<MOSHI_HOME>`.
 * 3. Active `MOSHI_TEST_PROFILE_DIR` sandbox → `<MOSHI_TEST_PROFILE_DIR>/home/.moshi`.
 * 4. Default user home → `<env.HOME || os.homedir()>/.moshi`.
 */
export function resolveMoshiHomeDir(options: ResolveMoshiHomeOptions = {}): string {
  const env = options.env ?? process.env;
  const callerHome = options.homeDir?.trim();
  if (callerHome) return resolve(callerHome, MOSHI_HOME_DIR_NAME);

  const explicitMoshiHome = env.MOSHI_HOME?.trim();
  if (explicitMoshiHome) return resolve(explicitMoshiHome);

  const testRoot = env.MOSHI_TEST_PROFILE_DIR?.trim();
  if (testRoot) return resolve(testRoot, "home", MOSHI_HOME_DIR_NAME);

  const baseHome = env.HOME?.trim() || homedir();
  return resolve(baseHome, MOSHI_HOME_DIR_NAME);
}

/** Resolves a path inside the local `.moshi` root directory. */
export function resolveMoshiPath(
  segments: readonly string[],
  options: ResolveMoshiHomeOptions = {},
): string {
  return join(resolveMoshiHomeDir(options), ...segments);
}
