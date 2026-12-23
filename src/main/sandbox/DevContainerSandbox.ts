import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { findExecutable } from "./executables";
import { cacheProbe, probeOutput } from "./probes";
import {
  canonicalSandboxPath,
  isWithin,
  validateCommand,
  type SandboxLaunch,
  type SandboxProfile,
} from "./SandboxProfile";

export interface DevContainerOptions {
  containerId?: string;
}

export function findDevContainerConfig(workspaceRoot: string): string | undefined {
  const root = canonicalSandboxPath(workspaceRoot);
  for (const relativePath of [".devcontainer/devcontainer.json", ".devcontainer.json"]) {
    const candidate = join(root, relativePath);
    if (!statSync(candidate, { throwIfNoEntry: false })?.isFile()) continue;
    const path = canonicalSandboxPath(candidate);
    if (!isWithin(path, root)) throw new Error("DevContainer configuration must be within the workspace");
    const jsonc = readFileSync(path, "utf8").replace(/^\ufeff/u, "");
    // Match quoted strings before comments so URLs and comment markers survive.
    const json = jsonc.replace(/"(?:[^"\\]|\\[\s\S])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu,
      (token) => token.startsWith('"') ? token : " ")
      .replace(/"(?:[^"\\]|\\[\s\S])*"(?:\s*,(?=\s*[}\]]))?|[\d\]}el]\s*,(?=\s*[}\]])/gu,
        (token) => token.endsWith(",") ? token.slice(0, -1) : token);
    let config: unknown;
    try {
      config = JSON.parse(json);
    } catch {
      throw new Error(`Invalid DevContainer JSONC in ${relativePath}`);
    }
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      throw new Error(`DevContainer configuration must be an object in ${relativePath}`);
    }
    return path;
  }
}

function validateContainerId(containerId: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(containerId)) throw new Error("Invalid DevContainer ID or name");
}

function devContainerProbe(options: DevContainerOptions) {
  const { containerId } = options;
  if (containerId !== undefined) validateContainerId(containerId);
  const executable = findExecutable(containerId === undefined ? "devcontainer" : "docker");
  if (!executable) return;
  const args = containerId === undefined
    ? ["--version"]
    : ["inspect", "--type", "container", "--format", "{{.State.Running}}", containerId];
  return { executable, args, containerId };
}

export function probeDevContainer(options: DevContainerOptions = {}): string | undefined {
  const probe = devContainerProbe(options);
  if (!probe) return;
  const result = spawnSync(probe.executable, probe.args, { timeout: 2_000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  if (result.status === 0 && (probe.containerId === undefined || result.stdout.trim() === "true")) return probe.executable;
}

const cachedProbe = cacheProbe(async (key) => {
  const { executable, args, containerId } = JSON.parse(key) as NonNullable<ReturnType<typeof devContainerProbe>>;
  const output = await probeOutput(executable, args);
  if (output !== undefined && (containerId === undefined || output.trim() === "true")) return executable;
});

export async function probeDevContainerAsync(options: DevContainerOptions = {}): Promise<string | undefined> {
  const probe = devContainerProbe(options);
  if (probe) return cachedProbe(JSON.stringify(probe));
}

export function wrapWithDevContainer(
  command: string, args: readonly string[], profile: SandboxProfile,
  options: DevContainerOptions = {}, executable?: string,
): SandboxLaunch {
  validateCommand(command, args);
  const cwd = canonicalSandboxPath(profile.workspaceRoot);
  if (options.containerId !== undefined) {
    validateContainerId(options.containerId);
    return { command: executable ?? "docker", args: ["exec", "-i", options.containerId, command, ...args], cwd };
  }

  const config = findDevContainerConfig(cwd);
  if (!config) throw new Error("Missing DevContainer configuration in the workspace");
  return {
    command: executable ?? "devcontainer",
    args: ["exec", "--workspace-folder", cwd, "--config", config, "--", command, ...args],
    cwd,
  };
}
