import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, link, lstat, mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

/** Below this a second process costs more than the blocks it would share. */
const CLONED_FROM_BYTES = 1024 * 1024;

let enabled: (() => boolean) | undefined;

/** Whether new worktrees may share blocks with the files they are given (the `cowCopy` switch). */
export function setCowCopy(next: (() => boolean) | undefined): void {
  enabled = next;
}

export function cowCopyEnabled(): boolean {
  return enabled?.() ?? true;
}

/**
 * One git-ignored file into a new worktree on this computer; what is already at the destination stays.
 * A large one is cloned where the disk can do that, by a child process: a clone that turns into a copy
 * must not hold up this one.
 */
export async function copyIgnoredFile(source: string, destination: string): Promise<void> {
  const clones = cowCopyEnabled() && (process.platform === "darwin" || process.platform === "linux");
  const file = clones ? await lstat(source) : undefined;
  if (file?.isFile() && file.size >= CLONED_FROM_BYTES && await cloned(source, destination)) return;
  await cp(source, destination, { force: false, errorOnExist: false, preserveTimestamps: true });
}

/** False when it could not be done and nothing is left of the attempt. */
async function cloned(source: string, destination: string): Promise<boolean> {
  const parent = dirname(destination);
  await mkdir(parent, { recursive: true });
  const temporary = join(parent, `.moshi-copy-${randomUUID()}`);
  try {
    await promisify(execFile)("cp", [
      process.platform === "darwin" ? "-c" : "--reflink=auto", "-p", "--", resolve(source), resolve(temporary),
    ], { timeout: 600_000 });
    // In one step, and never over a file that appeared meanwhile.
    await link(temporary, destination);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EEXIST";
  } finally {
    await rm(temporary, { force: true });
  }
}
