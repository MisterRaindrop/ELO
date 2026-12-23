import { promises as fs } from "node:fs";
import path from "node:path";

export function isStrictlyInside(parentReal: string, childReal: string): boolean {
  const relative = path.relative(parentReal, childReal);
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export async function isManagedAuthFile(profilePath: string, filePath: string): Promise<boolean> {
  try {
    const [profileReal, fileReal] = await Promise.all([fs.realpath(profilePath), fs.realpath(filePath)]);
    return isStrictlyInside(profileReal, fileReal);
  } catch {
    return false;
  }
}
