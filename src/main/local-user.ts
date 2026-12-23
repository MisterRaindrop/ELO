import { userInfo } from "node:os";

/**
 * The OS user Moshi runs as. A host record on a loopback address, ssh port 22, with this username
 * is this Mac (`isLocalHost`).
 */
export function currentLocalUser(): string | undefined {
  try {
    return userInfo().username || undefined;
  } catch {
    return process.env.USER || undefined;
  }
}
