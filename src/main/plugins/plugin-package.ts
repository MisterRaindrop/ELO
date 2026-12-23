import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { PLUGIN_MANIFEST_FILE } from "../../shared/plugins/plugin-manifest";

export const PLUGIN_MANIFEST_FILES = [PLUGIN_MANIFEST_FILE, "elo-plugin.json"];
export const PLUGIN_MANIFEST_MAX_BYTES = 256 * 1024;
export const PLUGIN_CONSENT_FILE = ".install-consent.json";

const slug = "[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?";
const pluginIdPattern = new RegExp(`^${slug}\\.${slug}$`, "u");

export function assertThirdPartyId(id: unknown): asserts id is string {
  if (typeof id !== "string" || !pluginIdPattern.test(id)) throw new Error("Invalid plugin ID");
  if (/^(?:moshi|elo)\./u.test(id)) throw new Error(`Reserved plugin ID: ${id}`);
  if (process.platform === "win32" && /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\./u.test(id)) throw new Error("Invalid plugin ID");
}

/** Reads an installer-owned JSON file without following a symlink or blocking on a special file. */
export async function readInstalledPluginJson(path: string): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Expected a regular file");
    return JSON.parse((await readPluginMetadata(file)).toString("utf8"));
  } finally {
    await file.close();
  }
}

export async function readPluginMetadata(file: FileHandle): Promise<Buffer> {
  const buffer = Buffer.alloc(PLUGIN_MANIFEST_MAX_BYTES + 1);
  let size = 0;
  while (size < buffer.length) {
    const { bytesRead } = await file.read(buffer, size, buffer.length - size, null);
    if (!bytesRead) break;
    size += bytesRead;
  }
  if (size > PLUGIN_MANIFEST_MAX_BYTES) throw new Error("Plugin metadata is too large");
  return buffer.subarray(0, size);
}
