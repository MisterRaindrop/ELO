// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execute = promisify(execFile);
const readPreference = async (key: string): Promise<string> =>
  (await execute("/usr/bin/defaults", ["read", "com.apple.HIToolbox", key], { timeout: 500, maxBuffer: 64 * 1024 })).stdout;

/** The selected input method wins over its backing US layout. Unknown always composes. */
export async function readMacOptionAuto(read = readPreference, platform: string = process.platform): Promise<boolean> {
  if (platform !== "darwin") return false;
  try {
    const selected = await read("AppleSelectedInputSources");
    if (!/InputSourceKind\s*=\s*"Keyboard Layout"/iu.test(selected) || /"(?:Input Mode|Keyboard Input Method)"/iu.test(selected)) return false;
    const id = (await read("AppleCurrentKeyboardLayoutInputSourceID")).trim().toLowerCase();
    return id === "com.apple.keylayout.us" || id === "com.apple.keylayout.abc";
  } catch { return false; }
}
